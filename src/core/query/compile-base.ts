/**
 * `.base` 编译器（P-14 动作 2 / C-05 §5 字段映射）。
 *
 * - 纯函数：`compileBase(ast, name?)` 只读 AST，不碰平台对象、不读时钟，同输入同字节。
 * - 顶层键白名单固定三键：`filters` / `properties` / `views`（第四键即契约违规）。
 * - `filters.and` 条数 = `where` 叶子数；`from` 非空时按 C-05 §5 追加 `file.folder == "<from>"`。
 * - `views[0].order` = `file.name` + `sum` 列 + `sort` 列（去重，保持书写顺序）。
 * - `views[0].limit` = AST 的 `limit`（缺省 200）；`limit: 0` 原样编译为 0，不擅自改成 1。
 * - 首行是迁移锚点 `# sunlight:queryVersion=1`（Bases 解析器忽略 YAML 注释）。
 * - YAML 手写序列化：只支持本卡用到的子集（map / seq / 标量），2 空格缩进，**不出 tab**。
 * - **平台规范形**（P-14 第三轮 / 审计 F2）：body 直接写成 Obsidian 平台
 *   `stringifyYaml(parseYaml(text))` 会原样保留的字节：
 *   ① `filters.and` 谓词用裸标量（不包单引号；平台序列化器会把单引号标量规范成裸标量）；
 *   ② `views[].order` 与 `views[].sort[].property` 不带 `note.` 前缀（平台 Bases 配置序列化器会剥掉它）；
 *   ③ `properties` 的键仍逐个以 `note.` 开头（卡面 A3 要求，平台保留）。
 *   这样平台关闭 leaf 回写 / parseYaml→stringifyYaml 写回都不会改动 body（只丢首行注释）。
 *   逐字节证明见 `QA/P-14/base-yaml.json`（canonicalBody 与两条平台写回同 sha256）。
 */
import type { Ast, ExprNode, PredNode, QueryValue, SortKey } from "./parser";

export const BASE_QUERY_VERSION = 1 as const;
export const BASE_FIRST_LINE = `# sunlight:queryVersion=${BASE_QUERY_VERSION}`;
export const BASE_TOP_LEVEL_KEYS = ["filters", "properties", "views"] as const;

export interface CompiledBase {
  ok: true;
  yaml: string;
  queryVersion: 1;
}

export interface CompileBaseFailure {
  ok: false;
  reason: string;
}

export type CompileBaseResult = CompiledBase | CompileBaseFailure;

/** YAML 单引号标量：内容里的单引号写成两个（YAML 规范），不产生 tab。 */
function singleQuoted(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

function doubleQuoted(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * 谓词表达式按 YAML 裸标量输出（平台序列化器对 `note.status == "done"` 就输出这一形态）。
 * 只有会破坏裸标量的字符（行首指示符、`: `、` #`、换行）才回退单引号；本卡查询块不会触发。
 */
function scalarOf(text: string): string {
  const unsafe = /[\t\n\r]/.test(text) || /^[-?:,[\]{}#&*!|>'"%@`]/.test(text) || /: | #/.test(text);
  return unsafe ? singleQuoted(text) : text;
}

/** 字段名 → `.base` 属性名：`file.*` 原样，其余一律 `note.` 前缀（A3 / `properties` 键专用）。 */
export function toPropertyId(field: string): string {
  return field.startsWith("file.") ? field : `note.${field}`;
}

/**
 * 字段名 → `views[].order` / `sort.property` 的写法：平台的 Bases 配置序列化器会剥掉
 * `note.` 前缀（实测 471B→421B 里 order/sort 的 `note.` 共 20B），所以生成时就按剥完后的写法产，
 * 平台回写才能逐字节保留（审计 F2）。
 */
export function toViewPropertyId(field: string): string {
  return field.startsWith("note.") ? field.slice("note.".length) : field;
}

/** 属性显示名：`status` → `Status`，`estimate_min` → `Estimate Min`。 */
export function displayNameOf(field: string): string {
  return field
    .split("_")
    .map((part) => (part.length === 0 ? part : part[0]!.toUpperCase() + part.slice(1)))
    .join(" ");
}

function literalOf(value: QueryValue): string {
  switch (value.kind) {
    case "string":
      return doubleQuoted(String(value.value));
    case "number":
      return String(value.value);
    case "date":
      return doubleQuoted(String(value.value));
    case "boolean":
      return value.value === true ? "true" : "false";
    case "call":
      return `${value.name}()`;
    case "list":
      return `[${value.items.map((item) => literalOf(item)).join(", ")}]`;
  }
}

function equalsOf(pred: PredNode): string {
  switch (pred.op) {
    case "=":
      return "==";
    case "in":
      return "in";
    default:
      return pred.op;
  }
}

/** 谓词 → Bases 过滤表达式；`not` / 括号 / or 组都在字符串里保留结构。 */
export function expressionOf(expr: ExprNode): string {
  if (expr.kind === "pred") {
    return `${toPropertyId(expr.field)} ${equalsOf(expr)} ${literalOf(expr.value)}`;
  }
  if (expr.kind === "not") {
    return `!(${expressionOf(expr.operand)})`;
  }
  const joiner = expr.kind === "and" ? " and " : " or ";
  return `(${expressionOf(expr.left)}${joiner}${expressionOf(expr.right)})`;
}

/** AND 链拆成合取项；OR 组保持单条表达式（C-05 §5：`or` 组不拆）。 */
function conjunctsOf(expr: ExprNode): ExprNode[] {
  if (expr.kind === "and") {
    return [...conjunctsOf(expr.left), ...conjunctsOf(expr.right)];
  }
  return [expr];
}

function fieldsOfPredicate(expr: ExprNode, out: string[]): void {
  if (expr.kind === "pred") {
    out.push(expr.field);
    return;
  }
  if (expr.kind === "not") {
    fieldsOfPredicate(expr.operand, out);
    return;
  }
  fieldsOfPredicate(expr.left, out);
  fieldsOfPredicate(expr.right, out);
}

/** 去重但保持首次出现顺序。 */
function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    out.push(value);
  }
  return out;
}

function sortProperty(sort: SortKey): string {
  return toViewPropertyId(sort.field);
}

/**
 * AST → `.base` 文本。`name` 写进 `views[0].name`（缺省 `Done tasks`）。
 * 失败只在 AST 自相矛盾（limit 非非负整数）时发生，不静默改写。
 */
export function compileBase(ast: Ast, name: string = "Done tasks"): CompileBaseResult {
  if (!Number.isInteger(ast.limit) || ast.limit < 0) {
    return { ok: false, reason: "bad-limit" };
  }
  const andItems: string[] = [];
  if (ast.from.trim().length > 0) {
    andItems.push(`file.folder == ${doubleQuoted(ast.from.trim())}`);
  }
  if (ast.where !== undefined) {
    for (const conjunct of conjunctsOf(ast.where)) {
      andItems.push(expressionOf(conjunct));
    }
  }

  const predicateFields: string[] = [];
  if (ast.where !== undefined) {
    fieldsOfPredicate(ast.where, predicateFields);
  }
  const sortFields: string[] = ast.sort.map((sort) => sort.field);
  const propertyFields = unique([...predicateFields, ...sortFields, ...ast.sum]).filter(
    (field) => !field.startsWith("file."),
  );
  const orderFields = unique(["file.name", ...ast.sum, ...sortFields].map((field) => toViewPropertyId(field)));

  const lines: string[] = [BASE_FIRST_LINE];
  if (andItems.length === 0) {
    lines.push("filters: {}", "properties:");
  } else {
    lines.push("filters:", "  and:");
    for (const item of andItems) {
      lines.push(`    - ${scalarOf(item)}`);
    }
    lines.push("properties:");
  }
  if (propertyFields.length === 0) {
    lines[lines.length - 1] = "properties: {}";
  } else {
    for (const field of propertyFields) {
      lines.push(`  note.${field}:`, `    displayName: ${displayNameOf(field)}`);
    }
  }

  lines.push("views:", "  - type: table", `    name: ${plainScalar(name)}`, "    order:");
  for (const field of orderFields) {
    lines.push(`      - ${field}`);
  }
  if (ast.sort.length === 0) {
    lines.push("    sort: []");
  } else {
    lines.push("    sort:");
    for (const sort of ast.sort) {
      lines.push(`      - property: ${sortProperty(sort)}`, `        direction: ${sort.dir === "desc" ? "DESC" : "ASC"}`);
    }
  }
  lines.push(`    limit: ${ast.limit}`);
  return { ok: true, yaml: `${lines.join("\n")}\n`, queryVersion: BASE_QUERY_VERSION };
}

/** 视图名用普通标量（避免引号噪音）；含特殊字符时回退单引号。 */
function plainScalar(text: string): string {
  if (/^[A-Za-z0-9 _.\-/]+$/.test(text) && text.trim().length > 0) {
    return text;
  }
  return singleQuoted(text);
}
