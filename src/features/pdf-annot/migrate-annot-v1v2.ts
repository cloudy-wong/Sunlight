import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-51 · C-06 深度附录「v1→v2 映射表」：批注锚点迁移。
 *
 * 映射（逐条照卡面）：
 *  - `pdf` → `pdf_path`（搬移，旧键丢弃；目标键已存在时新键优先）
 *  - `highlight` → `quote`（过 `normalizeQuote`：NFC + 空白压缩 + 截断 256 码点）
 *  - `anchor` → `annotation_id`（缺则按 §2 首次生成）
 *  - 缺 `rect` → `[0,0,0,0]` 并标 `migrated_from: v1`
 *  - 缺 `color` → `ffff00`
 *  - 缺 `schemaVersion` → 补 `2`
 *  - 其余字段原位保留、不删不改；未知字段照旧
 *
 * 幂等判据（失败模式②）：严格 `schemaVersion !== 2` 才迁移；第二次调用 `changed=[]`、
 * 序列化结果逐字节相同。**不用** `schemaVersion >= 2`（未来版本也不降级改写）。
 */
import {
  ANNOTATION_SCHEMA_VERSION,
  makeAnchorId,
  normalizeQuote,
  normalizeRect,
  type Rect,
} from "./anchor";
import { isPlainRecord, parseAnnotation, serializeAnnotation, type Fm } from "./annotation-schema";

export interface AnnotMigrationResult {
  fm: Fm;
  /** 本次实际改动的键（字段名）；空数组 = 已是 v2（二次迁移）。 */
  changed: string[];
}

export const MIGRATED_FROM_KEY = "migrated_from";
export const MIGRATED_FROM_V1 = "v1";

function hasOwn(record: Fm, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

const ZERO_RECT: Rect = [0, 0, 0, 0];

function sameRect(left: Rect, right: unknown): boolean {
  if (!Array.isArray(right) || right.length !== 4) {
    return false;
  }
  return left.every((value, index) => value === right[index]);
}

/**
 * v1 → v2（纯函数，不改入参）。
 * 对非对象输入返回 `{fm: {}, changed: []}`，由调用方按 `E-ANN-FM` 处理。
 */
export function migrateAnnotV1toV2(input: unknown): AnnotMigrationResult {
  if (!isPlainRecord(input)) {
    return { fm: {}, changed: [] };
  }
  const version = input["schemaVersion"];
  // 已是 v2 或更高：不迁移、不改写（幂等；未来版本不降级）。
  if (typeof version === "number" && version >= ANNOTATION_SCHEMA_VERSION) {
    return { fm: { ...input }, changed: [] };
  }

  const changed: string[] = [];
  const fm: Fm = {};

  // 1) 键搬移：保持原键序；目标键已存在则丢弃旧键，不制造重复键。
  const renames: Record<string, string> = {
    pdf: "pdf_path",
    highlight: "quote",
    anchor: "annotation_id",
  };
  for (const [key, value] of Object.entries(input)) {
    const target = renames[key];
    if (target === undefined) {
      fm[key] = value;
      continue;
    }
    if (hasOwn(input, target) || hasOwn(fm, target)) {
      continue;
    }
    fm[target] = value;
    changed.push(target);
  }

  // 2) quote 规范化（highlight 已搬来；v1 无 highlight 时也把已有 quote 归一）。
  if (typeof fm["quote"] === "string") {
    const normalized = normalizeQuote(fm["quote"]);
    if (normalized !== fm["quote"]) {
      fm["quote"] = normalized;
      changed.push("quote");
    }
  } else if (fm["quote"] !== undefined) {
    fm["quote"] = normalizeQuote(stringifyUnknown(fm["quote"]));
    changed.push("quote");
  }

  // 3) rect：缺 → [0,0,0,0] + migrated_from: v1（C-06 §3 D3 占位同形）。
  if (!hasOwn(fm, "rect") || !Array.isArray(fm["rect"]) || fm["rect"].length !== 4) {
    fm["rect"] = [...ZERO_RECT] as Rect;
    changed.push("rect");
    if (fm[MIGRATED_FROM_KEY] === undefined) {
      fm[MIGRATED_FROM_KEY] = MIGRATED_FROM_V1;
      changed.push(MIGRATED_FROM_KEY);
    }
  } else {
    const normalized = normalizeRect(fm["rect"]);
    if (!sameRect(normalized, fm["rect"])) {
      fm["rect"] = normalized;
      changed.push("rect");
    }
  }

  // 4) color：缺 → ffff00；已有非法值不静默改（留给 parseAnnotation 报 E-ANN-COLOR）。
  if (!hasOwn(fm, "color") || fm["color"] === undefined) {
    fm["color"] = "ffff00";
    changed.push("color");
  }

  // 5) annotation_id：anchor 已搬来则用它；缺则按 §2 首次生成（同输入同值）。
  if (typeof fm["annotation_id"] !== "string" || fm["annotation_id"].trim().length === 0) {
    const page = typeof fm["page"] === "number" ? fm["page"] : Number(fm["page"]);
    fm["annotation_id"] = makeAnchorId({
      pdf_path: typeof fm["pdf_path"] === "string" ? fm["pdf_path"] : "",
      page,
      rect: Array.isArray(fm["rect"]) ? (fm["rect"] as Rect) : [0, 0, 0, 0],
      color: typeof fm["color"] === "string" ? fm["color"] : "ffff00",
      quote: typeof fm["quote"] === "string" ? fm["quote"] : "",
    });
    changed.push("annotation_id");
  }

  // 6) schemaVersion：缺或 <2 → 补 2。
  if (fm["schemaVersion"] !== ANNOTATION_SCHEMA_VERSION) {
    fm["schemaVersion"] = ANNOTATION_SCHEMA_VERSION;
    changed.push("schemaVersion");
  }

  return { fm, changed: [...new Set(changed)] };
}

/**
 * 迁移 + 校验（写盘计划）：只有 ok 才允许调用方写盘。
 * 校验复用 `parseAnnotation`，并且要求 rect 全零占位必须带 `migrated_from: v1` 才放行。
 */
export interface AnnotMigrationPlanOk {
  ok: true;
  fm: Fm;
  changed: string[];
  serialized: string;
}

export interface AnnotMigrationPlanErr {
  ok: false;
  code: string;
  field: string;
  changed: string[];
}

export function planAnnotMigration(input: unknown): AnnotMigrationPlanOk | AnnotMigrationPlanErr {
  const migrated = migrateAnnotV1toV2(input);
  const parsed = parseAnnotation({ ...migrated.fm, type: migrated.fm["type"] ?? "annotation" });
  if (!parsed.ok) {
    return { ok: false, code: parsed.code, field: parsed.field, changed: migrated.changed };
  }
  return {
    ok: true,
    fm: migrated.fm,
    changed: migrated.changed,
    serialized: serializeAnnotation(parsed.fm, parsed.extra),
  };
}

/** 证据脚本用：把迁移结果写回整篇笔记（frontmatter 块 + 原正文）。 */
export function rewriteAnnotationNote(input: unknown, body = ""): { changed: string[]; text: string; ok: boolean } {
  const plan = planAnnotMigration(input);
  if (!plan.ok) {
    return { changed: plan.changed, text: "", ok: false };
  }
  const trimmed = body.replace(/^\n+/, "");
  return {
    changed: plan.changed,
    text: `---\n${plan.serialized}\n---\n${trimmed.length > 0 ? `\n${trimmed}\n` : ""}`,
    ok: true,
  };
}

export { migrateAnnotV1toV2 as migrateAnnotationV1ToV2 };
