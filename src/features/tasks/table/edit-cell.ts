/**
 * P-15 / 动作 4 · 任务表格单元格就地编辑（`status` / `priority` / `due`）。
 *
 * 卡片接口契约：`commitCellEdit(app, path, field, value)` 返回 Promise，
 * 兑现值为 `{ok:true; mutationId}` 或 `{ok:false; code:"EDIT-DUE-INVALID" 或 "EDIT-STATUS-ENUM"}`。
 * - 写库只走 `processFrontMatter`（ANCHORS#processFrontMatter，经 `core/mutation/process.ts`），
 *   不改 body、不重排未知字段；
 * - `before` 快照取在**写库之前**（失败模式②：快照若在写库之后取，撤销会把新值当旧值写回）；
 * - 每次成功编辑发**一条** `sunlight:write`（路径数组只有 1 项），并给撤销栈压一条 `source:"cell"` 记录；
 * - 校验先于写库：`due` 必须是真实存在的 `YYYY-MM-DD`（`2026-13-45` → `EDIT-DUE-INVALID`），
 *   `status` 只认 C-01 的五个值（`wip` → `EDIT-STATUS-ENUM`），`priority` 只认 `P0…P3`。
 */
import { toIsoTimestamp, type EventBus } from "../../../core/event-bus/bus";
import { nextMutationId } from "../../../core/mutation/mutation-id";
import { writeFrontMatter, type MutationHost } from "../../../core/mutation/process";
import type { UndoStack } from "../../../core/view-kit/undo-stack";
import type { EnumCatalog } from "../../../core/enums";
import type { CustomFieldPreference } from "../../../core/prefs/schema";
import { validateCustomFieldValue } from "../custom-fields";

/** C-01 §2 · task.status 五个合法值（顺序即 UI 下拉顺序）。 */
export const TASK_STATUS_VALUES = ["todo", "doing", "blocked", "done", "cancelled"] as const;
/** C-01 §2 · task.priority 四个合法值。 */
export const TASK_PRIORITY_VALUES = ["P0", "P1", "P2", "P3"] as const;

export type TaskStatus = (typeof TASK_STATUS_VALUES)[number];
export type TaskPriority = (typeof TASK_PRIORITY_VALUES)[number];

/** 表格里可就地编辑的三列（其余列只读）。 */
export const EDITABLE_FIELDS = ["status", "priority", "due"] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

/**
 * U3 · 物理键鼠编辑：相邻可编辑列（Tab/Shift+Tab 移动）。
 * 顺序固定为 EDITABLE_FIELDS 的 status→priority→due；两端返回 null（不环绕）。
 */
export function adjacentEditableField(field: EditableField, dir: 1 | -1): EditableField | null {
  const index = EDITABLE_FIELDS.indexOf(field);
  const next = index + dir;
  if (next < 0 || next >= EDITABLE_FIELDS.length) {
    return null;
  }
  return EDITABLE_FIELDS[next] ?? null;
}

export type CellEditCode =
  | "EDIT-DUE-INVALID"
  | "EDIT-STATUS-ENUM"
  | "EDIT-PRIORITY-ENUM"
  | "EDIT-FIELD-UNSUPPORTED"
  | "EDIT-WRITE-FAILED"
  | "EDIT-READ-ONLY"
  | "EDIT-CUSTOM-NUMBER"
  | "EDIT-CUSTOM-DATE"
  | "EDIT-CUSTOM-LIST";

/** 编辑宿主：真实 Obsidian 传 `this.app`，单测传磁盘宿主（结构相同）。 */
export interface CellEditHost extends MutationHost {
  bus?: EventBus;
  undoStack?: UndoStack;
  now?: () => number;
  /** 信封 `source`，默认 `feature.task-table`（C-04 §1 的 `<feature>.<part>`）。 */
  source?: string;
  /** T11 可选枚举目录；不传时沿用固定 status/priority 值域。 */
  enumCatalog?: EnumCatalog;
  /** T34 自定义字段定义；只读单元格编辑只认这里声明的 key。 */
  customFields?: readonly CustomFieldPreference[];
}

export type CellEditValueResult =
  | { ok: true; value: string }
  | { ok: false; code: CellEditCode; message: string };

export interface CellEditOk {
  ok: true;
  /** C-04 信封 id（`m-hex8-hex8`）；撤销写回复用它。 */
  mutationId: string;
  field: string;
  before: unknown;
  after: string;
  /** 本次写库耗时（ms，注入时钟）；A5 的 p95 采样来源。 */
  ms: number;
  /** 成功发到总线上的信封 id；总线未注入时为 null。 */
  eventId: string | null;
}

export interface CellEditFail {
  ok: false;
  code: CellEditCode;
  field: string;
  value: unknown;
  message: string;
}

export type CellEditResult = CellEditOk | CellEditFail;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 真实日历日期校验（`2026-02-30`、`2026-13-45` 都算非法）；年 0001…9999（C-01 §2）。 */
export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function allowedEnumValues(
  enumCatalog: EnumCatalog | undefined,
  id: "status" | "priority",
  fallback: readonly string[],
): readonly string[] {
  const definition = enumCatalog?.get(id) ?? enumCatalog?.byField(id);
  return definition === undefined ? fallback : definition.values.map((item) => item.value);
}

/** 单元格值校验：不传枚举目录时只放行 C-01 的固定值域；传入时用目录中的值域。 */
export function validateCellValue(
  field: string,
  value: unknown,
  enumCatalog?: EnumCatalog,
): CellEditValueResult {
  const text = typeof value === "string" ? value.trim() : value;
  if (field === "due") {
    if (typeof text !== "string" || !isValidIsoDate(text)) {
      return { ok: false, code: "EDIT-DUE-INVALID", message: `due 需为 YYYY-MM-DD 真实日期：${String(value)}` };
    }
    return { ok: true, value: text };
  }
  if (field === "status") {
    const allowed = allowedEnumValues(enumCatalog, "status", TASK_STATUS_VALUES);
    if (typeof text !== "string" || !allowed.includes(text)) {
      return {
        ok: false,
        code: "EDIT-STATUS-ENUM",
        message: `status 只认 ${allowed.join("/")}：${String(value)}`,
      };
    }
    return { ok: true, value: text };
  }
  if (field === "priority") {
    const allowed = allowedEnumValues(enumCatalog, "priority", TASK_PRIORITY_VALUES);
    if (typeof text !== "string" || !allowed.includes(text)) {
      return {
        ok: false,
        code: "EDIT-PRIORITY-ENUM",
        message: `priority 只认 ${allowed.join("/")}：${String(value)}`,
      };
    }
    return { ok: true, value: text };
  }
  return { ok: false, code: "EDIT-FIELD-UNSUPPORTED", message: `不可就地编辑的字段：${field}` };
}

function readFrontmatter(host: CellEditHost, path: string): Record<string, unknown> {
  try {
    // 真实 Obsidian 的 metadataCache 要 TFile：能解析就解析，解析不到退回 {path}（Node 替身）。
    const file = host.vault.getAbstractFileByPath?.(path) ?? { path };
    const frontmatter = host.metadataCache?.getFileCache(file)?.frontmatter;
    if (frontmatter === undefined) {
      return {};
    }
    return JSON.parse(JSON.stringify(frontmatter)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * 双击单元格提交一次编辑。成功：写 frontmatter（`processFrontMatter`）+ 压撤销栈 + 发 1 条信封。
 * 失败：不写库、不压栈、不发事件，只回错误码（UI 据此标红并保留原值，边界表第 1 / 6 行）。
 */
export async function commitCellEdit(
  app: CellEditHost,
  path: string,
  field: string,
  value: unknown,
): Promise<CellEditResult> {
  const checked = validateCellValue(field, value, app.enumCatalog);
  if (!checked.ok) {
    return { ok: false, code: checked.code, field, value, message: checked.message };
  }
  return performCellWrite(app, path, field, checked.value, checked.value);
}

/**
 * T34 · 自定义字段单元格提交：解析文本（空串删除键）后走同一写库/撤销/事件管线。
 * 只接受宿主 `customFields` 中声明过 key 的定义，避免任意 frontmatter 键被表格写入。
 */
export async function commitCustomFieldEdit(
  app: CellEditHost,
  path: string,
  field: string,
  value: unknown,
): Promise<CellEditResult> {
  const definition = (app.customFields ?? []).find((item) => item.key === field);
  if (definition === undefined) {
    return {
      ok: false,
      code: "EDIT-FIELD-UNSUPPORTED",
      field,
      value,
      message: `未定义的自定义字段：${field}`,
    };
  }
  const parsed = validateCustomFieldValue(definition.type, value);
  if (!parsed.ok) {
    return { ok: false, code: parsed.code, field, value, message: parsed.message };
  }
  return performCellWrite(app, path, field, parsed.value, parsed.after);
}

async function performCellWrite(
  app: CellEditHost,
  path: string,
  field: string,
  value: unknown,
  after: string,
): Promise<CellEditResult> {
  const now = app.now ?? (() => Date.now());
  const started = now();
  // 快照点必须在写库之前（失败模式②）。
  const beforeSnapshot = readFrontmatter(app, path);
  const before = beforeSnapshot[field];
  const mutationId = nextMutationId();
  const written = await writeFrontMatter(app, path, { [field]: value }, mutationId, { now });
  if (!written.ok) {
    return {
      ok: false,
      code: written.reason === "read-only" ? "EDIT-READ-ONLY" : "EDIT-WRITE-FAILED",
      field,
      value,
      message: written.error ?? String(written.reason),
    };
  }
  app.undoStack?.push({
    id: mutationId,
    at: now(),
    source: "cell",
    items: [{ path, before: { [field]: before }, after: { [field]: value } }],
  });
  let eventId: string | null = null;
  if (app.bus !== undefined) {
    const receipt = app.bus.emit(
      "sunlight:write",
      {
        mutationId,
        source: app.source ?? "feature.task-table",
        paths: [path],
        ts: toIsoTimestamp(now()),
      },
      { authorized: true },
    );
    if (receipt.delivered) {
      eventId = mutationId;
    }
  }
  return {
    ok: true,
    mutationId,
    field,
    before,
    after,
    ms: now() - started,
    eventId,
  };
}
