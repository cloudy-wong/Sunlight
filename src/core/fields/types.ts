/**
 * 字段元数据基础类型（R-KEY-01 / R-FLTR-02）。
 *
 * 字段的 key、标签、类型、操作符、比较器、格式化器与展示能力都从这里统一描述；
 * 查询解析器、求值器与后续视图只消费字段目录，不再各自维护字段类型表。
 */

export type FieldType = "string" | "number" | "date" | "string[]" | "number[]";

export type CompareOp = "=" | "!=" | ">" | ">=" | "<" | "<=" | "contains" | "in";

/** 比较策略：由纯逻辑/视图按字段类型统一选用，禁止在视图内另行判断字段名。 */
export type FieldComparator = "text" | "number" | "date" | "string-list" | "number-list";

/** 格式化策略：缺失值统一返回空串，未知原始值保持可读而不强行改写。 */
export type FieldFormatter = "text" | "number" | "date" | "string-list" | "number-list";

/** 字段可以被哪些消费者发现/展示；视图按能力取列表，而不是维护字段名常量。 */
export interface FieldCapabilities {
  column: boolean;
  filter: boolean;
  sort: boolean;
  sum: boolean;
  card: boolean;
  edit: boolean;
}

export interface FieldDefinition {
  readonly key: string;
  readonly label: string;
  readonly type: FieldType;
  readonly operators: readonly CompareOp[];
  readonly comparator: FieldComparator;
  readonly formatter: FieldFormatter;
  readonly capabilities: Readonly<FieldCapabilities>;
  /** true = 通过注册表新增的自定义字段；false = 内置字段。 */
  readonly custom: boolean;
  readonly description?: string;
}

export interface FieldDefinitionInput {
  key: string;
  label: string;
  type: FieldType;
  description?: string;
  operators?: readonly CompareOp[];
  comparator?: FieldComparator;
  formatter?: FieldFormatter;
  capabilities?: Partial<FieldCapabilities>;
}

/** 查询解析/求值所需的最小只读字段目录。 */
export interface FieldCatalog {
  get(key: string): FieldDefinition | undefined;
  has(key: string): boolean;
  keys(): readonly string[];
  list(): readonly FieldDefinition[];
  typeOf(key: string): FieldType | undefined;
  fieldsFor(capability: keyof FieldCapabilities): readonly FieldDefinition[];
}
