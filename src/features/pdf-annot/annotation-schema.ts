/**
 * P-51 · C-06 §1/§2/§7 批注 frontmatter 解析与序列化 + `flags.pdfAnnot` 三处门控。
 *
 * 设计口径：
 *  - 对 obsidian 运行时零依赖（同 `doc-schema.ts` / `tasks/migrate.ts` 先例），
 *    Node 单测、QA 证据脚本、Obsidian 渲染进程跑同一份代码；
 *  - `parseAnnotation()` 只做「读回 + 校验 + 归一化」，不写盘；错误码只用
 *    C-06 接口契约里的 `AN01 | AN04 | E-ANN-COLOR | E-ANN-FM`；
 *  - `AN04` 在契约里是错误码、在 C-06 §7 边界表里又要求「钳位后批注保留」，
 *    因此 `ParseErr` 多带一个可选 `clamped`（不破坏必填三键的接口形状），
 *    调用方拿到 `clamped` 后仍可序列化保留该批注；
 *  - 未知键（`my_flag`、`last-updated` 等）不丢：`ParseOk.extra` 带出，
 *    `serializeAnnotation()` 先展开 `extra` 再覆盖已知键（C-01 未知字段保留）。
 */
import {
  ANNOTATION_SCHEMA_VERSION,
  isRectOutOfRange,
  makeAnchorId,
  normalizeColor,
  normalizeQuote,
  normalizeRect,
  normalizeVaultPath,
  round3,
  type AnnotationFm,
  type Rect,
} from "./anchor";
import { t } from "../../core/i18n/index";

export {
  ANNOTATION_SCHEMA_VERSION,
  ANCHOR_ID_RE,
  ANCHOR_QUOTE_MAX_CODE_POINTS,
  ANCHOR_SEPARATOR,
  anchorLevel,
  isRectOutOfRange,
  makeAnchorId,
  normalizeColor,
  normalizeQuote,
  normalizeRect,
  normalizeVaultPath,
  normalizeQuote as normalizeQuoteText,
  type AnnotationFm,
  type Rect,
} from "./anchor";

/** 已解析 frontmatter 的通用形状（caller 可来自 Obsidian metadataCache）。 */
export type Fm = Record<string, unknown>;

export type AnnotationErrorCode = "AN01" | "AN04" | "E-ANN-COLOR" | "E-ANN-FM";

export interface ParseOk {
  ok: true;
  fm: AnnotationFm;
  /** 未知键（C-01：`my_flag` 等原样保留；A1 读回要看得见）。 */
  extra: Record<string, unknown>;
}

export interface ParseErr {
  ok: false;
  code: AnnotationErrorCode;
  field: string;
  /** 仅 `AN04` + `field="rect"` 时给：C-06 §7「钳到 0…1 … 批注保留」后的矩形。 */
  clamped?: Rect;
}

export type ParseResult = ParseOk | ParseErr;

/** C-06 §1 的已知业务键（顺序即 `serializeAnnotation` 的固定键序）。 */
export const ANNOTATION_KEYS = [
  "type",
  "schemaVersion",
  "annotation_id",
  "pdf_path",
  "page",
  "rect",
  "color",
  "quote",
  "note_path",
  "created",
  "updated",
] as const;

const KNOWN_KEY_SET = new Set<string>(ANNOTATION_KEYS);

/** C-06 §1：ISO-8601 带偏移、毫秒精度。 */
const ISO_WITH_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:[+-]\d{2}:\d{2})$/;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 本地时区的 ISO-8601（带偏移、毫秒），C-06 §1 的 `created`/`updated` 默认值。 */
export function toIsoWithOffset(ms: number = Date.now()): string {
  const date = new Date(ms);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` +
    `.${String(date.getMilliseconds()).padStart(3, "0")}` +
    `${sign}${pad2(Math.floor(absolute / 60))}:${pad2(absolute % 60)}`
  );
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_WITH_OFFSET_RE.test(value);
}

/** AN01：库内相对路径 + `.pdf` 扩展名（`..` 段、绝对路径、盘符一律拒绝）。 */
export function isVaultPdfPath(value: unknown): boolean {
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }
  if (/^[A-Za-z]:/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return false;
  }
  const normalized = normalizeVaultPath(value);
  if (normalized.length === 0 || normalized.split("/").includes("..")) {
    return false;
  }
  return /\.pdf$/i.test(normalized);
}

/** `note_path` 同样要求库内相对路径（不要求 `.pdf`）。 */
export function isVaultNotePath(value: unknown): boolean {
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }
  if (/^[A-Za-z]:/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return false;
  }
  const normalized = normalizeVaultPath(value);
  return normalized.length > 0 && !normalized.split("/").includes("..");
}

function requireIntInRange(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

/**
 * C-06 §1：`parseAnnotation(fm)`。
 *
 * 成功 → `{ok:true, fm, extra}`（默认值已回填、rect 已三位小数定点、quote 已 NFC/压缩/截断）；
 * 失败 → `{ok:false, code, field}`。判定顺序：结构 → type → pdf_path → note_path →
 * schemaVersion → page → rect → color → quote → created/updated → annotation_id。
 */
export function parseAnnotation(input: unknown): ParseResult {
  if (!isPlainRecord(input)) {
    return { ok: false, code: "E-ANN-FM", field: "frontmatter" };
  }
  const fm = input;

  if (fm["type"] !== "annotation") {
    return { ok: false, code: "E-ANN-FM", field: "type" };
  }

  if (!isVaultPdfPath(fm["pdf_path"])) {
    return { ok: false, code: "AN01", field: "pdf_path" };
  }
  const pdfPath = normalizeVaultPath(fm["pdf_path"] as string);

  if (!isVaultNotePath(fm["note_path"])) {
    return { ok: false, code: "E-ANN-FM", field: "note_path" };
  }
  const notePath = normalizeVaultPath(fm["note_path"] as string);

  const rawVersion = fm["schemaVersion"];
  if (rawVersion !== undefined) {
    if (rawVersion !== ANNOTATION_SCHEMA_VERSION) {
      // v1 必须先跑 migrateAnnotV1toV2；未来版本不降级。
      return { ok: false, code: "E-ANN-FM", field: "schemaVersion" };
    }
  }

  const page = requireIntInRange(fm["page"], 1, 9999);
  if (page === null) {
    return { ok: false, code: "AN04", field: "page" };
  }

  const rawRect = fm["rect"];
  if (!Array.isArray(rawRect) || rawRect.length !== 4) {
    return { ok: false, code: "AN04", field: "rect", clamped: normalizeRect(rawRect) };
  }
  const clamped = normalizeRect(rawRect);
  if (isRectOutOfRange(rawRect)) {
    return { ok: false, code: "AN04", field: "rect", clamped };
  }

  const rawColor = fm["color"];
  const color = rawColor === undefined ? "ffff00" : normalizeColor(rawColor);
  if (color === null) {
    return { ok: false, code: "E-ANN-COLOR", field: "color" };
  }

  const rawQuote = fm["quote"];
  if (rawQuote !== undefined && typeof rawQuote !== "string") {
    return { ok: false, code: "E-ANN-FM", field: "quote" };
  }
  const quote = normalizeQuote(rawQuote as string | undefined);

  const now = toIsoWithOffset();
  const rawCreated = fm["created"];
  if (rawCreated !== undefined && !isTimestamp(rawCreated)) {
    return { ok: false, code: "E-ANN-FM", field: "created" };
  }
  const created = rawCreated ?? now;
  const rawUpdated = fm["updated"];
  if (rawUpdated !== undefined && !isTimestamp(rawUpdated)) {
    return { ok: false, code: "E-ANN-FM", field: "updated" };
  }
  const updated = rawUpdated ?? created;

  const rawId = fm["annotation_id"];
  if (rawId !== undefined && (typeof rawId !== "string" || rawId.trim().length === 0)) {
    return { ok: false, code: "E-ANN-FM", field: "annotation_id" };
  }
  // §2.6：已写入的 id 不重算；缺失才按 §2 首次生成（AN02 的「保留原 id」同此）。
  const annotationId =
    typeof rawId === "string" && rawId.trim().length > 0
      ? rawId.trim()
      : makeAnchorId({ pdf_path: pdfPath, page, rect: clamped, color, quote });

  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fm)) {
    if (!KNOWN_KEY_SET.has(key)) {
      extra[key] = value;
    }
  }

  const normalized: AnnotationFm = {
    type: "annotation",
    schemaVersion: ANNOTATION_SCHEMA_VERSION,
    annotation_id: annotationId,
    pdf_path: pdfPath,
    page,
    rect: clamped,
    color,
    quote,
    note_path: notePath,
    created,
    updated,
  };
  return { ok: true, fm: normalized, extra };
}

function emitYamlString(value: string): string {
  const plainSafe =
    /^[A-Za-z0-9][A-Za-z0-9 ._/@()+-]*$/.test(value) &&
    !/^(?:true|false|null|yes|no|on|off|~)$/i.test(value) &&
    !/^-?\d+(?:\.\d+)?$/.test(value);
  return plainSafe ? value : JSON.stringify(value);
}

function emitYamlScalar(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "null";
  }
  if (typeof value === "string") {
    return emitYamlString(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => emitYamlScalar(item)).join(", ")}]`;
  }
  return JSON.stringify(value);
}

/**
 * C-06 §1：序列化 annotation frontmatter。
 *
 * 键序：先输出 `extra` 的未知键（`my_flag`/`last-updated`…），再按 `ANNOTATION_KEYS`
 * 的固定顺序覆盖已知键（`extra` 里若混入已知键，以 `fm` 为准）。返回**不含** `---`
 * 分隔线的 YAML 文本；证据脚本用 `annotationNote()` 拼成整篇笔记。
 */
export function serializeAnnotation(fm: AnnotationFm, extra: Fm = {}): string {
  const merged: Record<string, unknown> = { ...extra };
  for (const key of ANNOTATION_KEYS) {
    merged[key] = fm[key];
  }
  return Object.entries(merged)
    .map(([key, value]) => `${key}: ${emitYamlScalar(value)}`)
    .join("\n");
}

/** 整篇笔记内容（frontmatter 块 + 正文），供证据脚本/后续卡写库使用。 */
export function annotationNote(fm: AnnotationFm, extra: Fm = {}, body = ""): string {
  const trimmed = body.replace(/^\n+/, "");
  return `---\n${serializeAnnotation(fm, extra)}\n---\n${trimmed.length > 0 ? `\n${trimmed}\n` : ""}`;
}

/* ------------------------------------------------------------------------- */
/* flags.pdfAnnot 三处门控（视图 / 命令 / 设置段；P-52 注册视图时接同一判定） */
/* ------------------------------------------------------------------------- */

export const PDF_ANNOT_VIEW_TYPE = "sunlight-pdf-margin";
export const PDF_ANNOT_COMMAND_ID = "sunlight:open-pdf-annotations";
export const PDF_ANNOT_COMMAND_NAME = t("features.pdf-annot.14ca4cef");

export interface PdfAnnotFlagsHost {
  flags?: Record<string, boolean> | undefined;
}

/** 唯一判定入口：视图、命令、设置段都调它（C-03 §4.4 三处同时移除）。 */
export function pdfAnnotEnabled(settings: PdfAnnotFlagsHost | null | undefined): boolean {
  return settings?.flags?.["pdfAnnot"] === true;
}

export interface PdfAnnotRegistrationPlan {
  enabled: boolean;
  viewType: string | null;
  commandId: string | null;
}

export function pdfAnnotRegistrationPlan(
  settings: PdfAnnotFlagsHost | null | undefined,
): PdfAnnotRegistrationPlan {
  const enabled = pdfAnnotEnabled(settings);
  return {
    enabled,
    viewType: enabled ? PDF_ANNOT_VIEW_TYPE : null,
    commandId: enabled ? PDF_ANNOT_COMMAND_ID : null,
  };
}

export interface PdfAnnotCommand {
  id: string;
  name: string;
  callback: () => void;
}

export interface PdfAnnotHost {
  settings: PdfAnnotFlagsHost | null | undefined;
  addCommand?: (command: PdfAnnotCommand) => void;
  registerView?: (type: string, create: (leaf: unknown) => unknown) => void;
  createView?: (leaf: unknown) => unknown;
  open?: () => void;
}

export interface PdfAnnotAttachment {
  enabled: boolean;
  viewRegistered: boolean;
  commandRegistered: boolean;
}

/** `flags.pdfAnnot=false` 时 `registerView` / `addCommand` 调用数恒为 0（A6）。 */
export function attachPdfAnnot(host: PdfAnnotHost): PdfAnnotAttachment {
  const plan = pdfAnnotRegistrationPlan(host.settings);
  if (!plan.enabled) {
    return { enabled: false, viewRegistered: false, commandRegistered: false };
  }
  let viewRegistered = false;
  if (host.registerView !== undefined && host.createView !== undefined) {
    host.registerView(PDF_ANNOT_VIEW_TYPE, host.createView);
    viewRegistered = true;
  }
  let commandRegistered = false;
  if (host.addCommand !== undefined) {
    host.addCommand({
      id: PDF_ANNOT_COMMAND_ID,
      name: PDF_ANNOT_COMMAND_NAME,
      callback: () => {
        host.open?.();
      },
    });
    commandRegistered = true;
  }
  return { enabled: true, viewRegistered, commandRegistered };
}

export interface PdfAnnotSettingsParent {
  createEl: (tag: string, options?: { cls?: string; text?: string }) => unknown;
}

export interface PdfAnnotSettingsRender {
  rendered: boolean;
  rows: number;
}

/** `flags.pdfAnnot=false` → 设置页 PDF 段 0 行、0 次 DOM 创建（A6）。 */
export function renderPdfAnnotSettings(
  parent: PdfAnnotSettingsParent,
  settings: PdfAnnotFlagsHost | null | undefined,
): PdfAnnotSettingsRender {
  if (!pdfAnnotEnabled(settings)) {
    return { rendered: false, rows: 0 };
  }
  parent.createEl("h3", { text: t("features.pdf-annot.6e5bd707") });
  parent.createEl("p", { text: t("features.pdf-annot.c0661daa") });
  return { rendered: true, rows: 2 };
}

/** 证据脚本用：把解析失败原因写成一行（不抛错）。 */
export function describeParseError(error: ParseErr): string {
  return `${error.code} ${error.field}${error.clamped === undefined ? "" : ` clamped=[${error.clamped.map((value) => round3(value)).join(", ")}]`}`;
}
