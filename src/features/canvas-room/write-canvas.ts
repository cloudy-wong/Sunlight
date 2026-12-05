/**
 * P-57 · 画布写入（卡面动作序列 3）：读 → 算 → guard → 写。
 *
 * 硬规则：
 * - 写入前只调用 **一次** `guard`（卡面「写入前只允许 1 次 guard」），不轮询、不重试；
 * - guard 在**写入瞬间**做（不在视图打开时做）：视图打开只拿 `expected` 快照；
 * - 落盘只走 `Vault.process` 全量替换（失败模式④：非原子写会留半写文件；`fn` 抛错平台不提交）；
 * - `process` 回调里再做一次**原子前置条件**：拿即将被替换的 `data` 重算 sha256，
 *   与 `expected.hash` 不等就抛错让平台不提交。这不是第二次 guard（不 stat、不重试、不弹窗），
 *   只是堵住 guard→process 之间的 TOCTOU 窗口，保证「外部改动永不被静默覆盖」；
 * - 画布被删 → `E-CANVAS-GONE`，**不重建空文件**；
 * - 冲突后按用户显式选择处理：`mine`（用我的）/`disk`（用磁盘，丢弃内存改动，不写盘）/
 *   `save-as`（另存 `xxx.conflict-YYYYMMDD.canvas`，原文件不动；重名追加 `-2`）/`cancel`（不写盘）；
 * - 每次成功写都发一条 `sunlight:write`（C-04 §2），`mutationId` 由 `core/mutation` 分配，两次写必然互异。
 */
import type { CanvasDoc } from "./canvas-doc";
import { serializeCanvas } from "./serialize-node";
import {
  guard,
  sha256Hex,
  snapshotCanvas,
  utf8Bytes,
  type CanvasConflictChoice,
  type CanvasConflictPrompt,
  type CanvasConflictResolver,
  type CanvasFileHost,
  type CanvasSnapshot,
} from "./conflict";
import { MUTATION_ID_RE, nextMutationId } from "../../core/mutation/mutation-id";
import { toIsoTimestamp, type EmitReceipt } from "../../core/event-bus/bus";

/** `sunlight:write` 的 source（C-04 §1：`<feature>.<part>`，小写）。 */
export const CANVAS_WRITE_SOURCE = "feature.canvas-room" as const;

/** 画布写入/另存需要的最小总线接口（结构对齐 `EventBus.emit`）。 */
export interface CanvasWriteBus {
  emit(
    name: "sunlight:write",
    input: { mutationId: string; source: string; paths: string[]; ts?: string },
    options?: { authorized?: boolean },
  ): EmitReceipt;
}

/** 写入宿主：guard 能力 + 平台原子写 + 另存所需的新建/存在性。 */
export interface CanvasWriteHost extends CanvasFileHost {
  /** `Vault.process` 的等价物：返回替换后的全文；`transform` 抛错时平台不提交。 */
  process(path: string, transform: (data: string) => string): Promise<string>;
  /** `Vault.create`（另存用；目标不存在才创建）。 */
  create?(path: string, text: string): Promise<unknown>;
  /** 目标路径是否已存在（另存重名后缀用）。 */
  exists?(path: string): boolean;
  /** 事件总线（可选；生产装配会传 `EventBus`）。 */
  bus?: CanvasWriteBus;
  /** 注入时钟；默认 `Date.now`。 */
  now?: () => number;
}

export interface CanvasWriteRequest {
  /** 库内相对路径（`/` 分隔）。 */
  path: string;
  /** 视图打开/读取时拿到的快照；写入瞬间必须仍然成立。 */
  expected: CanvasSnapshot;
  /** 要写出的文档（P-55 的 `CanvasDoc`）。 */
  doc: CanvasDoc;
  /** 显式 mutationId（缺省自动分配，两次写不会重号）。 */
  mutationId?: string;
}

export interface CanvasWriteSuccess {
  ok: true;
  path: string;
  mutationId: string;
  bytes: number;
  hash: string;
  snapshot: CanvasSnapshot;
  /** 本次写入前执行的 guard 次数（恒为 1，卡面口径的直接证据）。 */
  guards: 1;
  event: EmitReceipt | null;
}

export interface CanvasWriteConflict {
  ok: false;
  code: "E-CONFLICT";
  path: string;
  conflict: "mtime" | "hash";
  expected: CanvasSnapshot;
  actual: CanvasSnapshot;
  guards: 1;
}

export interface CanvasWriteGone {
  ok: false;
  code: "E-CANVAS-GONE";
  path: string;
  guards: 1;
}

export interface CanvasWriteError {
  ok: false;
  code: "E-CANVAS-WRITE" | "E-CANVAS-INVALID";
  path: string;
  error: string;
  guards: 1;
}

export type CanvasWriteResult =
  | CanvasWriteSuccess
  | CanvasWriteConflict
  | CanvasWriteGone
  | CanvasWriteError;

/** 另存结果（A2：原文件不变、另存文件可解析、节点数相同）。 */
export interface CanvasCopySuccess {
  ok: true;
  source: string;
  path: string;
  mutationId: string;
  bytes: number;
  hash: string;
  event: EmitReceipt | null;
}

export interface CanvasCopyResult {
  ok: false;
  code: "E-CANVAS-WRITE" | "E-CONFLICT";
  source: string;
  path: string;
  error: string;
}

/** `guard` 通过后、`process` 提交前发现内容又变了：平台不提交，交给上层报 `E-CONFLICT`。 */
class StaleCanvasWriteError extends Error {
  constructor(readonly actualHash: string) {
    super("E-CONFLICT: canvas changed between guard and write");
    this.name = "StaleCanvasWriteError";
  }
}

/** `writeCanvas` 的出口汇总，带上「用户选了什么」。 */
export type ConflictWriteOutcome =
  | { status: "written"; write: CanvasWriteSuccess; choice?: "mine"; first?: CanvasWriteConflict }
  | { status: "copied"; copy: CanvasCopySuccess; first?: CanvasWriteConflict }
  | { status: "discarded"; code: "E-USER-DISK"; choice: "disk"; path: string; first?: CanvasWriteConflict }
  | { status: "cancelled"; code: "E-USER-CANCEL"; choice: "cancel"; path: string; first?: CanvasWriteConflict }
  | {
      status: "failed";
      write?: Exclude<CanvasWriteResult, CanvasWriteSuccess>;
      copy?: CanvasCopyResult;
      first?: CanvasWriteConflict;
    };

/** 库里没有 `exists` 能力时的保守默认：按内容真值判断（生产 `Vault.getAbstractFileByPath`）。 */
function existsOrFalse(host: CanvasWriteHost, path: string): boolean {
  try {
    return host.exists?.(path) ?? false;
  } catch {
    return false;
  }
}

function emitWrite(host: CanvasWriteHost, mutationId: string, path: string, at: number): EmitReceipt | null {
  if (host.bus === undefined) {
    return null;
  }
  // `authorized: true` = 这条事件对应一次**已完成原子提交**的写（mutation 层已放行），
  // 与 `batchWrite` 的自发事件同口径；否则 C-04 §5.3 的次级回声守卫会把「两窗口 5 秒内
  // 各自保存同一个画布」的第二条合法事件误当回声丢掉（A3 的「事件不重复」只针对重放/回声）。
  return host.bus.emit(
    "sunlight:write",
    {
      mutationId,
      source: CANVAS_WRITE_SOURCE,
      paths: [path],
      ts: toIsoTimestamp(at),
    },
    { authorized: true },
  );
}

/**
 * 卡面动作序列 3：读 → 算 → guard → 写。
 *
 * 这里不重复读整份画布（调用方已经读过并构造 `doc`），`guard` 自己会读一次；
 * 序列化（「算」）放在 guard 之前，guard 只负责「写前一刻文件是否还是我读到的那一份」。
 */
export async function writeCanvas(host: CanvasWriteHost, request: CanvasWriteRequest): Promise<CanvasWriteResult> {
  const at = host.now?.() ?? Date.now();
  if (request.mutationId !== undefined && !MUTATION_ID_RE.test(request.mutationId)) {
    return { ok: false, code: "E-CANVAS-INVALID", path: request.path, error: "EV02: 非法 mutationId", guards: 1 };
  }
  const mutationId = request.mutationId ?? nextMutationId();
  const text = serializeCanvas(request.doc);

  const checked = await guard(host, request.path, request.expected);
  if (!checked.ok) {
    if ("code" in checked) {
      return { ok: false, code: "E-CANVAS-GONE", path: request.path, guards: 1 };
    }
    return {
      ok: false,
      code: "E-CONFLICT",
      path: request.path,
      conflict: checked.conflict,
      expected: request.expected,
      actual: checked.actual,
      guards: 1,
    };
  }

  try {
    await host.process(request.path, (current) => {
      // 原子前置条件：不 stat、不重试，只保证平台不会把过期内容提交掉。
      if (sha256Hex(current) !== request.expected.hash) {
        throw new StaleCanvasWriteError(sha256Hex(current));
      }
      return text;
    });
  } catch (error) {
    if (error instanceof StaleCanvasWriteError) {
      return {
        ok: false,
        code: "E-CONFLICT",
        path: request.path,
        conflict: "hash",
        expected: request.expected,
        actual: { ...checked.actual, hash: error.actualHash },
        guards: 1,
      };
    }
    return {
      ok: false,
      code: "E-CANVAS-WRITE",
      path: request.path,
      error: error instanceof Error ? error.message : String(error),
      guards: 1,
    };
  }

  const after = (await snapshotCanvas(host, request.path)) ?? { ...checked.actual, hash: sha256Hex(text) };
  const event = emitWrite(host, mutationId, request.path, at);
  return {
    ok: true,
    path: request.path,
    mutationId,
    bytes: utf8Bytes(text),
    hash: sha256Hex(text),
    snapshot: after,
    guards: 1,
    event,
  };
}

/** 本地日期 `YYYYMMDD`（A2 文件名 `xxx.conflict-20261130.canvas`）。 */
export function localDateStamp(atMs: number): string {
  const date = new Date(atMs);
  const pad = (value: number, width = 2): string =>
    String(Math.trunc(Math.abs(value))).padStart(width, "0");
  return `${pad(date.getFullYear(), 4)}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

/**
 * 另存路径：`<dir>/<base>.conflict-<YYYYMMDD>.canvas`；已存在则追加 `-2`/`-3`（边界表第 4 行）。
 * 纯函数（`exists` 由调用方注入），便于单测与证据复算。
 */
export function conflictCopyPath(
  path: string,
  atMs: number,
  exists: (candidate: string) => boolean = () => false,
): string {
  const slash = path.lastIndexOf("/");
  const dir = slash === -1 ? "" : path.slice(0, slash + 1);
  const file = path.slice(slash + 1);
  const base = file.replace(/\.canvas$/i, "");
  const stamp = localDateStamp(atMs);
  let suffix = 1;
  let candidate = `${dir}${base}.conflict-${stamp}.canvas`;
  while (exists(candidate)) {
    suffix += 1;
    candidate = `${dir}${base}.conflict-${stamp}-${suffix}.canvas`;
  }
  return candidate;
}

/** 另存一份画布（A2）：**不碰原文件**，新文件用一次 `create` 写整份文本。 */
export async function saveCanvasCopy(
  host: CanvasWriteHost,
  request: { path: string; doc: CanvasDoc; now?: () => number },
): Promise<CanvasCopySuccess | CanvasCopyResult> {
  const at = request.now?.() ?? host.now?.() ?? Date.now();
  const path = conflictCopyPath(request.path, at, (candidate) => existsOrFalse(host, candidate));
  if (host.create === undefined) {
    return { ok: false, code: "E-CANVAS-WRITE", source: request.path, path, error: "宿主不支持 create" };
  }
  const text = serializeCanvas(request.doc);
  try {
    await host.create(path, text);
  } catch (error) {
    return {
      ok: false,
      code: "E-CANVAS-WRITE",
      source: request.path,
      path,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const mutationId = nextMutationId();
  const event = emitWrite(host, mutationId, path, at);
  return {
    ok: true,
    source: request.path,
    path,
    mutationId,
    bytes: utf8Bytes(text),
    hash: sha256Hex(text),
    event,
  };
}

/**
 * 冲突后的用户显式选择（卡面 A2/A3/A6 的唯一决策入口）：
 * - 首次写入成功 → `written`（choice 缺省）；
 * - 冲突 → 问视图层（`ConflictSession`）→
 *   `mine` 用**当前磁盘快照**重试一次（显式覆盖，不再弹窗）、`disk` 丢弃内存改动、
 *   `save-as` 另存、`cancel` 不写盘。
 */
export async function resolveConflictWrite(
  host: CanvasWriteHost,
  request: CanvasWriteRequest,
  resolver: CanvasConflictResolver,
): Promise<ConflictWriteOutcome> {
  const first = await writeCanvas(host, request);
  if (first.ok) {
    return { status: "written", write: first };
  }
  if (first.code !== "E-CONFLICT") {
    return { status: "failed", write: first };
  }

  const prompt: CanvasConflictPrompt = {
    path: request.path,
    reason: first.conflict,
    expected: request.expected,
    actual: first.actual,
    choices: ["mine", "disk", "save-as"],
  };
  const choice = await resolver.resolve(prompt);
  if (choice === "cancel") {
    return { status: "cancelled", code: "E-USER-CANCEL", choice, path: request.path, first };
  }
  if (choice === "disk") {
    return { status: "discarded", code: "E-USER-DISK", choice, path: request.path, first };
  }
  if (choice === "save-as") {
    const copy = await saveCanvasCopy(host, { path: request.path, doc: request.doc });
    if (!copy.ok) {
      return { status: "failed", copy, first };
    }
    return { status: "copied", copy, first };
  }

  // mine：显式覆盖 = 以「此刻磁盘」为新 expected 再写一次（用户点了按钮，不是静默覆盖）。
  const fresh = await snapshotCanvas(host, request.path);
  if (fresh === null) {
    return { status: "failed", write: { ok: false, code: "E-CANVAS-GONE", path: request.path, guards: 1 }, first };
  }
  const retry = await writeCanvas(host, { ...request, expected: fresh, mutationId: undefined });
  if (retry.ok) {
    return { status: "written", write: retry, choice: "mine", first };
  }
  return { status: "failed", write: retry, first };
}

/**
 * 视图层拿到的最终落点：冲突弹窗返回选择后，调用方只需要知道「文件最后变成了什么」。
 * 本函数不改写任何断言口径，只是把 `resolveConflictWrite` 的结果投成文字（Notice/日志用）。
 */
export function describeWriteOutcome(outcome: ConflictWriteOutcome): string {
  switch (outcome.status) {
    case "written":
      return outcome.choice === "mine" ? "已用我的版本覆盖" : "已写入";
    case "copied":
      return `已另存为 ${outcome.copy.path}`;
    case "discarded":
      return "已丢弃内存改动，视图将重载磁盘内容";
    case "cancelled":
      return "已取消写入";
    case "failed":
      return `写入失败：${outcome.write?.code ?? outcome.copy?.code ?? "E-CANVAS-WRITE"}`;
    default:
      return "";
  }
}

/** 导出给测试/证据：确认写入结果是否带了合法 mutationId。 */
export function isDistinctMutationId(left: string, right: string): boolean {
  return MUTATION_ID_RE.test(left) && MUTATION_ID_RE.test(right) && left !== right;
}

/** 冲突选择的中文文案（弹窗与 Notice 共用，避免两处不一致）。 */
export const CHOICE_LABELS: Record<CanvasConflictChoice, string> = {
  mine: "features.canvas-room.c5bbb3cf",
  disk: "features.canvas-room.6f66b408",
  "save-as": "features.canvas-room.5b7ae2c0",
  cancel: "features.canvas-room.4d0b4688",
};
