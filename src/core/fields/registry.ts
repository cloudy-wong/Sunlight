import { stringifyUnknown } from "../util/stringify";
import {
  type CompareOp,
  type FieldCapabilities,
  type FieldCatalog,
  type FieldComparator,
  type FieldDefinition,
  type FieldDefinitionInput,
  type FieldFormatter,
  type FieldType,
} from "./types";

export const FIELD_TYPE_VALUES: readonly FieldType[] = ["string", "number", "date", "string[]", "number[]"];

const FIELD_TYPE_SET = new Set<string>(FIELD_TYPE_VALUES);
const CAPABILITY_KEYS: readonly (keyof FieldCapabilities)[] = ["column", "filter", "sort", "sum", "card", "edit"];
const CAPABILITY_SET = new Set<string>(CAPABILITY_KEYS);

/**
 * 合法字段 key：可包含拉丁字母、中文/其他 Unicode 字母、数字、下划线、连字符，
 * 以及用于 `file.*` 的点分段；不能为空，不能以数字或连字符开头，不能包含空白或标点。
 * 与查询 tokenizer 的 ident 规则保持一致。
 */
export const FIELD_KEY_PATTERN = /^[_\p{L}][_\p{L}\p{N}-]*(?:\.[_\p{L}][_\p{L}\p{N}-]*)*$/u;

/** 与查询语法/字面量冲突的词，禁止注册为自定义字段 key。 */
export const RESERVED_FIELD_KEYS: ReadonlySet<string> = new Set([
  "and",
  "or",
  "not",
  "from",
  "where",
  "sort",
  "limit",
  "sum",
  "contains",
  "in",
  "asc",
  "desc",
  "true",
  "false",
  "today",
  "startofweek",
  "startofmonth",
  "now",
]);

export type FieldDefinitionErrorCode =
  | "READ_ONLY"
  | "EMPTY_KEY"
  | "INVALID_KEY"
  | "RESERVED_KEY"
  | "DUPLICATE_KEY"
  | "EMPTY_LABEL"
  | "INVALID_TYPE"
  | "INVALID_OPERATOR"
  | "INVALID_COMPARATOR"
  | "INVALID_FORMATTER"
  | "INVALID_CAPABILITY";

export class FieldDefinitionError extends Error {
  readonly code: FieldDefinitionErrorCode;
  readonly key: string;

  constructor(code: FieldDefinitionErrorCode, key: string, message: string) {
    super(message);
    this.name = "FieldDefinitionError";
    this.code = code;
    this.key = key;
  }
}

export type FieldKeyValidation =
  | { ok: true }
  | { ok: false; code: "EMPTY_KEY" | "INVALID_KEY" | "RESERVED_KEY"; message: string };

/** 只做结构校验，不修改输入，也不访问任何笔记数据。 */
export function validateFieldKey(key: string): FieldKeyValidation {
  if (typeof key !== "string" || key.trim().length === 0) {
    return { ok: false, code: "EMPTY_KEY", message: "字段 key 不能为空" };
  }
  if (key !== key.trim()) {
    return { ok: false, code: "INVALID_KEY", message: `字段 key 不能包含首尾空白：\`${key}\`` };
  }
  if (!FIELD_KEY_PATTERN.test(key)) {
    return {
      ok: false,
      code: "INVALID_KEY",
      message: `字段 key 只能由字母（含中文）、数字、下划线、连字符组成，且不能以数字/连字符开头：\`${key}\``,
    };
  }
  if (key.startsWith("file.")) {
    return { ok: false, code: "RESERVED_KEY", message: `字段 key \`${key}\` 使用系统保留前缀 file.` };
  }
  if (RESERVED_FIELD_KEYS.has(key)) {
    return { ok: false, code: "RESERVED_KEY", message: `字段 key \`${key}\` 与查询语法保留字冲突` };
  }
  return { ok: true };
}

const OPERATORS_BY_TYPE: Readonly<Record<FieldType, readonly CompareOp[]>> = Object.freeze({
  string: Object.freeze(["=", "!=", ">", ">=", "<", "<=", "contains", "in"] as CompareOp[]),
  number: Object.freeze(["=", "!=", ">", ">=", "<", "<=", "in"] as CompareOp[]),
  date: Object.freeze(["=", "!=", ">", ">=", "<", "<=", "in"] as CompareOp[]),
  "string[]": Object.freeze(["=", "!=", "contains", "in"] as CompareOp[]),
  "number[]": Object.freeze(["=", "!=", "in"] as CompareOp[]),
});

const COMPARATOR_BY_TYPE: Readonly<Record<FieldType, FieldComparator>> = Object.freeze({
  string: "text",
  number: "number",
  date: "date",
  "string[]": "string-list",
  "number[]": "number-list",
});

const FORMATTER_BY_TYPE: Readonly<Record<FieldType, FieldFormatter>> = Object.freeze({
  string: "text",
  number: "number",
  date: "date",
  "string[]": "string-list",
  "number[]": "number-list",
});

export function operatorsForType(type: FieldType): readonly CompareOp[] {
  return OPERATORS_BY_TYPE[type];
}

export function comparatorForType(type: FieldType): FieldComparator {
  return COMPARATOR_BY_TYPE[type];
}

export function formatterForType(type: FieldType): FieldFormatter {
  return FORMATTER_BY_TYPE[type];
}

function core(
  key: string,
  label: string,
  type: FieldType,
  options: Omit<FieldDefinitionInput, "key" | "label" | "type"> = {},
): FieldDefinitionInput {
  return { key, label, type, ...options };
}

/**
 * 内置字段定义：字段名/Schema 的唯一来源。
 * 顺序保持与旧 `FIELD_TYPES` 一致，便于核对迁移前后键集合相同。
 */
export const CORE_FIELD_DEFINITIONS: readonly FieldDefinitionInput[] = Object.freeze([
  core("type", "类型", "string", { capabilities: { edit: false } }),
  core("schemaVersion", "结构版本", "number", { capabilities: { edit: false } }),
  core("status", "状态", "string"),
  core("priority", "优先级", "string"),
  core("due", "截止日期", "date"),
  core("start", "开始日期", "date"),
  core("owner", "负责人", "string"),
  core("depends_on", "依赖任务", "string[]"),
  core("repeat", "重复规则", "string"),
  core("estimate_min", "预估分钟", "number"),
  core("area", "领域", "string"),
  core("media_kind", "媒体类型", "string"),
  core("rating", "评分", "number"),
  core("finished_on", "完成日期", "date"),
  core("creator", "创作者", "string"),
  core("year", "年份", "number"),
  core("isbn_or_doi", "ISBN/DOI", "string"),
  core("source_kind", "来源类型", "string"),
  core("authors", "作者", "string[]"),
  core("doi", "DOI", "string"),
  core("url", "链接", "string"),
  core("citekey", "引文键", "string"),
  core("read_status", "阅读状态", "string"),
  core("client_kind", "客户类型", "string"),
  core("last_contact", "最近联系", "date"),
  core("cadence_days", "联系周期（天）", "number"),
  core("channel", "渠道", "string"),
  core("order_ids", "订单编号", "string[]"),
  core("last_contact_source", "最近联系来源", "string"),
  core("ignored_sources", "忽略来源", "string[]"),
  core("date", "日期", "date"),
  core("weather", "天气", "string"),
  core("sleep_hours", "睡眠（小时）", "number"),
  core("exercise_min", "运动（分钟）", "number"),
  core("mood", "心情", "number"),
  core("amount", "金额", "number"),
  core("currency", "货币", "string"),
  core("category", "分类", "string"),
  core("account", "账户", "string"),
  core("direction", "收支方向", "string"),
  // C-06 annotation 字段（只做白名单/类型，不重复定义语义）
  core("pdf_path", "PDF 路径", "string"),
  core("page", "页码", "number"),
  core("rect", "高亮矩形", "number[]"),
  core("color", "颜色", "string"),
  core("quote", "引文", "string"),
  core("note_path", "笔记路径", "string"),
  core("created", "创建时间", "string", { capabilities: { edit: false } }),
  core("updated", "更新时间", "string", { capabilities: { edit: false } }),
  core("file.name", "文件名", "string", { capabilities: { edit: false } }),
  core("file.path", "文件路径", "string", { capabilities: { edit: false } }),
  core("file.folder", "文件夹", "string", { capabilities: { edit: false } }),
  core("file.mtime", "修改时间", "number", { capabilities: { edit: false, sum: false } }),
]);

export interface FieldRegistryOptions {
  /** 默认 true；设为 false 时创建空注册表（测试/独立目录用）。 */
  includeCore?: boolean;
  definitions?: readonly FieldDefinitionInput[];
  readOnly?: boolean;
}

export class FieldRegistry implements FieldCatalog {
  private readonly definitions = new Map<string, FieldDefinition>();
  private readonly readOnly: boolean;

  constructor(options: FieldRegistryOptions = {}) {
    this.readOnly = options.readOnly === true;
    if (options.includeCore !== false) {
      for (const definition of CORE_FIELD_DEFINITIONS) {
        this.insert(definition, false);
      }
    }
    for (const definition of options.definitions ?? []) {
      this.insert(definition, true);
    }
  }

  /** 注册自定义字段；重复 key、保留 key、非法类型/操作符/能力都会抛出带 code 的 FieldDefinitionError。 */
  register(input: FieldDefinitionInput): FieldDefinition {
    if (this.readOnly) {
      throw new FieldDefinitionError("READ_ONLY", input.key, "该字段注册表只读，不能注册字段");
    }
    return this.insert(input, true);
  }

  get(key: string): FieldDefinition | undefined {
    return this.definitions.get(key);
  }

  has(key: string): boolean {
    return this.definitions.has(key);
  }

  typeOf(key: string): FieldType | undefined {
    return this.definitions.get(key)?.type;
  }

  keys(): readonly string[] {
    return Object.freeze([...this.definitions.keys()]);
  }

  list(): readonly FieldDefinition[] {
    return Object.freeze([...this.definitions.values()]);
  }

  types(): Readonly<Record<string, FieldType>> {
    const result: Record<string, FieldType> = {};
    for (const definition of this.definitions.values()) {
      result[definition.key] = definition.type;
    }
    return Object.freeze(result);
  }

  fieldsFor(capability: keyof FieldCapabilities): readonly FieldDefinition[] {
    return Object.freeze([...this.definitions.values()].filter((definition) => definition.capabilities[capability]));
  }

  private insert(input: FieldDefinitionInput, custom: boolean): FieldDefinition {
    const key = input.key;
    const keyCheck = validateFieldKey(key);
    if (!keyCheck.ok) {
      // 内置 file.* 属于系统只读伪字段，允许进入核心目录；自定义注册仍然禁止该前缀。
      const systemFileField = !custom && keyCheck.code === "RESERVED_KEY" && key.startsWith("file.");
      if (!systemFileField) {
        throw new FieldDefinitionError(keyCheck.code, key, keyCheck.message);
      }
    }
    if (this.definitions.has(key)) {
      throw new FieldDefinitionError("DUPLICATE_KEY", key, `字段 key \`${key}\` 已存在，不能重复注册`);
    }
    if (typeof input.label !== "string" || input.label.trim().length === 0) {
      throw new FieldDefinitionError("EMPTY_LABEL", key, `字段 \`${key}\` 缺少非空标签`);
    }
    if (!FIELD_TYPE_SET.has(input.type)) {
      throw new FieldDefinitionError("INVALID_TYPE", key, `字段 \`${key}\` 的类型不受支持：${String(input.type)}`);
    }
    const defaultOperators = operatorsForType(input.type);
    let operators: readonly CompareOp[] = defaultOperators;
    if (input.operators !== undefined) {
      const seen = new Set<string>();
      for (const operator of input.operators) {
        if (!defaultOperators.includes(operator) || seen.has(operator)) {
          throw new FieldDefinitionError(
            "INVALID_OPERATOR",
            key,
            `字段 \`${key}\`(${input.type}) 不支持操作符 \`${String(operator)}\` 或操作符重复`,
          );
        }
        seen.add(operator);
      }
      operators = Object.freeze([...input.operators]);
    }
    const comparator = input.comparator ?? comparatorForType(input.type);
    if (comparator !== comparatorForType(input.type)) {
      throw new FieldDefinitionError(
        "INVALID_COMPARATOR",
        key,
        `字段 \`${key}\`(${input.type}) 的比较器必须是 ${comparatorForType(input.type)}，收到 ${String(comparator)}`,
      );
    }
    const formatter = input.formatter ?? formatterForType(input.type);
    if (formatter !== formatterForType(input.type)) {
      throw new FieldDefinitionError(
        "INVALID_FORMATTER",
        key,
        `字段 \`${key}\`(${input.type}) 的格式化器必须是 ${formatterForType(input.type)}，收到 ${String(formatter)}`,
      );
    }
    for (const capability of Object.keys(input.capabilities ?? {})) {
      if (!CAPABILITY_SET.has(capability)) {
        throw new FieldDefinitionError("INVALID_CAPABILITY", key, `字段 \`${key}\` 的展示能力不受支持：${capability}`);
      }
    }
    const capabilities: FieldCapabilities = {
      column: true,
      filter: true,
      sort: true,
      sum: input.type === "number",
      card: true,
      edit: custom || !key.startsWith("file."),
      ...(input.capabilities ?? {}),
    };
    for (const capability of CAPABILITY_KEYS) {
      if (typeof capabilities[capability] !== "boolean") {
        throw new FieldDefinitionError(
          "INVALID_CAPABILITY",
          key,
          `字段 \`${key}\` 的展示能力 ${capability} 必须是布尔值`,
        );
      }
    }
    const definition: FieldDefinition = Object.freeze({
      key,
      label: input.label.trim(),
      type: input.type,
      operators: Object.freeze([...operators]),
      comparator,
      formatter,
      capabilities: Object.freeze(capabilities),
      custom,
      ...(input.description === undefined ? {} : { description: input.description }),
    });
    this.definitions.set(key, definition);
    return definition;
  }
}

/** 只读内置字段目录：查询解析/求值的默认实现。 */
export const CORE_FIELD_CATALOG: FieldRegistry = new FieldRegistry({ includeCore: true, readOnly: true });

/** 应用/测试使用：每次返回独立可变注册表，避免调用方之间互相污染。 */
export function createFieldRegistry(
  options: Omit<FieldRegistryOptions, "includeCore" | "readOnly"> & { includeCore?: boolean } = {},
): FieldRegistry {
  return new FieldRegistry({ ...options, readOnly: false });
}

/** 缺失字段返回 present=false，未知/异常值原样返回；不写入、不猜测、不替换为默认值。 */
export interface FieldReadResult {
  readonly definition: FieldDefinition;
  readonly present: boolean;
  readonly value: unknown;
}

export function readFieldValue(
  frontmatter: Record<string, unknown> | null | undefined,
  definition: FieldDefinition,
): FieldReadResult {
  if (frontmatter === null || frontmatter === undefined || !Object.prototype.hasOwnProperty.call(frontmatter, definition.key)) {
    return { definition, present: false, value: undefined };
  }
  return { definition, present: true, value: frontmatter[definition.key] };
}

/** 按字段元数据的 formatter 渲染文本；缺失值恒为空串，未知值保留原始可读形式。 */
export function formatFieldValue(definition: FieldDefinition, raw: unknown): string {
  if (raw === undefined || raw === null) {
    return "";
  }
  const listText = (items: readonly unknown[]): string =>
    items
      .filter((item) => item !== undefined && item !== null)
      .map((item) => stringifyUnknown(item))
      .join(", ");
  switch (definition.formatter) {
    case "string-list":
    case "number-list":
      return Array.isArray(raw) ? listText(raw) : stringifyUnknown(raw);
    case "date":
    case "number":
    case "text":
    default:
      return Array.isArray(raw) ? listText(raw) : stringifyUnknown(raw);
  }
}
