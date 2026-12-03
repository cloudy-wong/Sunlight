/**
 * 查询块解析器（P-10 动作 4 / C-05 §2 EBNF）。
 *
 * - 五子句顺序固定、各至多出现一次：`from` → `where` → `sort` → `limit` → `sum`；
 * - 递归下降：expr = term { (and|or) term }，term = not term | ( expr ) | pred；
 * - 运算符 6 个：`=` `!=` `>` `>=` `<` `<=`，外加 `contains` / `in`（C-05 §2）；
 *   卡片 A5 / 边界表用 `==` 写法，这里作为 `=` 的同义写法接受（差异记入 run.log）；
 * - 错误对象固定 Q001–Q006，带 `{line, column/col, offset}`（1-based 行/列，0-based 偏移）；
 * - 复杂度（C-05 §3 逐条对齐）：`n` ≤20000、去重字段 f ≤8、谓词 ≤64、`sum` ≤4、`limit` ≤1000、`n·f` ≤160000；
 *   任一越界 → Q005，error 里带 `observed` 与 `limit`（50000→160000 的修订见 `QA/P-10/run.log` §10 / OPEN-14）。
 */
import { makeQueryError, suggestFieldNames, type ErrorPosition, type QueryError } from "./errors";

export type CompareOp = "=" | "!=" | ">" | ">=" | "<" | "<=" | "contains" | "in";
export type FieldType = "string" | "number" | "date" | "string[]" | "number[]";
export type SortDir = "asc" | "desc";

/** C-01 §2 字段字典 + C-05 §2 的 file.* 白名单；不在表内 → Q001。 */
export const FIELD_TYPES: Readonly<Record<string, FieldType>> = {
  type: "string",
  schemaVersion: "number",
  status: "string",
  priority: "string",
  due: "date",
  start: "date",
  owner: "string",
  depends_on: "string[]",
  repeat: "string",
  estimate_min: "number",
  area: "string",
  media_kind: "string",
  rating: "number",
  finished_on: "date",
  creator: "string",
  year: "number",
  isbn_or_doi: "string",
  source_kind: "string",
  authors: "string[]",
  doi: "string",
  url: "string",
  citekey: "string",
  read_status: "string",
  client_kind: "string",
  last_contact: "date",
  cadence_days: "number",
  channel: "string",
  order_ids: "string[]",
  last_contact_source: "string",
  ignored_sources: "string[]",
  date: "date",
  weather: "string",
  sleep_hours: "number",
  exercise_min: "number",
  mood: "number",
  amount: "number",
  currency: "string",
  category: "string",
  account: "string",
  direction: "string",
  // C-06 annotation 字段（只做白名单/类型，不重复定义语义）
  pdf_path: "string",
  page: "number",
  rect: "number[]",
  color: "string",
  quote: "string",
  note_path: "string",
  created: "string",
  updated: "string",
  "file.name": "string",
  "file.path": "string",
  "file.folder": "string",
  "file.mtime": "number",
};

export interface ScalarValue {
  kind: "string" | "number" | "date" | "boolean";
  value: string | number | boolean;
}

export interface ListValue {
  kind: "list";
  items: QueryValue[];
}

export interface CallValue {
  kind: "call";
  name: "today" | "startofweek" | "startofmonth" | "now";
}

export type QueryValue = ScalarValue | ListValue | CallValue;

export interface PredNode {
  kind: "pred";
  field: string;
  fieldType: FieldType;
  op: CompareOp;
  value: QueryValue;
  line: number;
  col: number;
  offset: number;
}

export interface BinaryNode {
  kind: "and" | "or";
  left: ExprNode;
  right: ExprNode;
}

export interface NotNode {
  kind: "not";
  operand: ExprNode;
}

export type ExprNode = BinaryNode | NotNode | PredNode;

export interface SortKey {
  field: string;
  dir: SortDir;
}

export interface Ast {
  from: string;
  where?: ExprNode;
  sort: SortKey[];
  limit: number;
  sum: string[];
}

export type ParseResult = { ast: Ast } | { error: QueryError };

export interface ParseOptions {
  /** `from` 前缀过滤后的文件数 n（默认 10000 = 10k 语料）。 */
  n?: number;
  maxProduct?: number;
  maxFields?: number;
  maxPredicates?: number;
  maxSum?: number;
  maxLimit?: number;
  maxN?: number;
}

/**
 * 复杂度预算，逐条对齐 `contracts/C-05.md` §3（:47）：
 * `n ≤ 20000`、`f ≤ 8`、谓词节点 ≤ 64、`sum` 项 ≤ 4、`limit ≤ 1000`（默认 200）、`n·f ≤ 160000`。
 * 2026-12-01T12:25 用户裁定把 `maxProduct` 由卡面 50000 改为 160000（OPEN-14 / waiver.json）。
 */
export const COMPLEXITY_LIMITS = {
  maxN: 20000,
  maxFields: 8,
  maxPredicates: 64,
  maxSum: 4,
  maxLimit: 1000,
  maxProduct: 160000,
} as const;

const CLAUSES = ["from", "where", "sort", "limit", "sum"] as const;
type ClauseName = (typeof CLAUSES)[number];
const OPS: readonly CompareOp[] = ["=", "!=", ">", ">=", "<", "<=", "contains", "in"];
const CALL_NAMES = ["today", "startofweek", "startofmonth", "now"] as const;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

interface Token {
  kind: "ident" | "string" | "number" | "date" | "op" | "punct";
  text: string;
  line: number;
  col: number;
  offset: number;
  length: number;
}

class ParseFailure extends Error {
  readonly error: QueryError;
  constructor(error: QueryError) {
    super(error.message);
    this.error = error;
  }
}

function fail(code: QueryError["code"], message: string, position: ErrorPosition, hint?: string[]): never {
  throw new ParseFailure(makeQueryError(code, message, hint === undefined ? position : { ...position, hint }));
}

/** Q003 的提示：期望类型 + 字符串值要引号（卡片附录 `需加引号` 的现场算法版）。 */
function typeHint(fieldType: FieldType): string[] {
  switch (fieldType) {
    case "string":
      return ["需加引号"];
    case "date":
      return ["期望 date（YYYY-MM-DD）"];
    case "string[]":
      return ["期望字符串或字符串列表"];
    case "number[]":
      return ["期望数字或数字列表"];
    default:
      return ["期望 number"];
  }
}

/** Q002 的提示：该字段类型下合法且语义正确的运算符（卡片附录 hint 的现场算法版）。 */
const KNOWN_FIELDS: readonly string[] = Object.keys(FIELD_TYPES);

function legalOperators(fieldType: FieldType): string[] {
  switch (fieldType) {
    case "number":
    case "date":
      return ["=", "!=", ">", ">=", "<", "<="];
    case "string[]":
    case "number[]":
      return ["contains", "in", "=", "!="];
    default:
      return ["=", "!=", "contains", "in"];
  }
}

function tokenPosition(token: Token, blockStartLine: number, snippet: string): ErrorPosition {
  return { line: token.line, col: token.col, offset: token.offset, length: token.length, snippet, blockStartLine };
}

function tokenizeLine(line: string, lineNo: number, startOffset: number, blockStartLine: number): Token[] {
  const tokens: Token[] = [];
  const snippet = line;
  let index = 0;
  const at = (length: number, col: number, offset: number): ErrorPosition => ({
    line: lineNo,
    col,
    offset,
    length,
    snippet,
    blockStartLine,
  });
  while (index < line.length) {
    const ch = line[index] as string;
    if (ch === " " || ch === "\t") {
      index += 1;
      continue;
    }
    const col = index + 1;
    const offset = startOffset + index;
    if (ch === '"') {
      const end = line.indexOf('"', index + 1);
      if (end === -1) {
        // Q004：标出从引号到行尾的整段，length = 剩余长度（C-05 §4）。
        fail("Q004", `Q004 引号到行尾未闭合（第${lineNo}行第${col}列）`, at(line.length - index, col, offset), ["补右引号"]);
      }
      tokens.push({ kind: "string", text: line.slice(index + 1, end), line: lineNo, col, offset, length: end + 1 - index });
      index = end + 1;
      continue;
    }
    const rest = line.slice(index);
    const dateMatch = /^\d{4}-\d{2}-\d{2}/.exec(rest);
    if (dateMatch !== null) {
      tokens.push({ kind: "date", text: dateMatch[0], line: lineNo, col, offset, length: dateMatch[0].length });
      index += dateMatch[0].length;
      continue;
    }
    const numberMatch = /^-?\d+(?:\.\d+)?/.exec(rest);
    if (numberMatch !== null) {
      tokens.push({ kind: "number", text: numberMatch[0], line: lineNo, col, offset, length: numberMatch[0].length });
      index += numberMatch[0].length;
      continue;
    }
    const identMatch = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/.exec(rest);
    if (identMatch !== null) {
      tokens.push({ kind: "ident", text: identMatch[0], line: lineNo, col, offset, length: identMatch[0].length });
      index += identMatch[0].length;
      continue;
    }
    const two = line.slice(index, index + 2);
    if (two === "!=" || two === ">=" || two === "<=" || two === "==") {
      tokens.push({ kind: "op", text: two, line: lineNo, col, offset, length: 2 });
      index += 2;
      continue;
    }
    if (ch === "=" || ch === ">" || ch === "<") {
      tokens.push({ kind: "op", text: ch, line: lineNo, col, offset, length: 1 });
      index += 1;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === ",") {
      tokens.push({ kind: "punct", text: ch, line: lineNo, col, offset, length: 1 });
      index += 1;
      continue;
    }
    fail("Q001", `Q001 非法字符 \`${ch}\`（第${lineNo}行第${col}列）`, at(1, col, offset), ["双引号字符串", "运算符", "字段名"]);
  }
  return tokens;
}

function normalizeOp(text: string): CompareOp {
  return text === "==" ? "=" : (text as CompareOp);
}

class ExpressionParser {
  private cursor = 0;
  private readonly predicates: PredNode[] = [];

  constructor(
    private readonly tokens: Token[],
    private readonly blockStartLine: number,
    private readonly snippet: string,
    private readonly whereAnchor: ErrorPosition,
  ) {}

  parse(): ExprNode {
    if (this.tokens.length === 0) {
      fail("Q001", "Q001 where 后缺表达式", this.whereAnchor);
    }
    const expr = this.parseOr();
    const leftover = this.tokens[this.cursor];
    if (leftover !== undefined) {
      fail("Q001", `Q001 where 后有多余 token \`${leftover.text}\``, tokenPosition(leftover, this.blockStartLine, this.snippet));
    }
    return expr;
  }

  predicateNodes(): PredNode[] {
    return this.predicates;
  }

  private peek(): Token | undefined {
    return this.tokens[this.cursor];
  }

  private next(): Token | undefined {
    const token = this.tokens[this.cursor];
    this.cursor += 1;
    return token;
  }

  private isIdent(token: Token | undefined, text: string): boolean {
    return token !== undefined && token.kind === "ident" && token.text === text;
  }

  private parseOr(): ExprNode {
    let left = this.parseAnd();
    while (this.isIdent(this.peek(), "or")) {
      this.cursor += 1;
      const right = this.parseAnd();
      left = { kind: "or", left, right };
    }
    return left;
  }

  private parseAnd(): ExprNode {
    let left = this.parseNot();
    while (this.isIdent(this.peek(), "and")) {
      this.cursor += 1;
      const right = this.parseNot();
      left = { kind: "and", left, right };
    }
    return left;
  }

  private parseNot(): ExprNode {
    if (this.isIdent(this.peek(), "not")) {
      this.cursor += 1;
      return { kind: "not", operand: this.parseNot() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExprNode {
    const token = this.peek();
    if (token === undefined) {
      fail("Q001", "Q001 表达式不完整", this.whereAnchor);
    }
    if (token.kind === "punct" && token.text === "(") {
      this.cursor += 1;
      const inner = this.parseOr();
      const close = this.next();
      if (close === undefined || close.kind !== "punct" || close.text !== ")") {
        const position = close === undefined ? tokenPosition(token, this.blockStartLine, this.snippet) : tokenPosition(close, this.blockStartLine, this.snippet);
        fail("Q001", "Q001 括号未闭合", position);
      }
      return inner;
    }
    return this.parsePredicate();
  }

  private parsePredicate(): PredNode {
    const fieldToken = this.next();
    if (fieldToken === undefined || fieldToken.kind !== "ident") {
      const position = fieldToken === undefined ? this.whereAnchor : tokenPosition(fieldToken, this.blockStartLine, this.snippet);
      fail("Q001", "Q001 谓词缺少字段名", position);
    }
    const fieldType = FIELD_TYPES[fieldToken.text];
    if (fieldType === undefined) {
      fail(
        "Q001",
        `Q001 未知字段 \`${fieldToken.text}\`（不在 C-01 字段字典 / file.* 白名单内）`,
        tokenPosition(fieldToken, this.blockStartLine, this.snippet),
        suggestFieldNames(fieldToken.text, KNOWN_FIELDS),
      );
    }
    const opToken = this.next();
    const isWordOp = opToken !== undefined && opToken.kind === "ident" && (opToken.text === "contains" || opToken.text === "in");
    if (opToken === undefined || (opToken.kind !== "op" && !isWordOp)) {
      const position = opToken === undefined ? tokenPosition(fieldToken, this.blockStartLine, this.snippet) : tokenPosition(opToken, this.blockStartLine, this.snippet);
      fail("Q001", `Q001 字段 \`${fieldToken.text}\` 后缺运算符`, position);
    }
    const op = normalizeOp(opToken.text);
    if (!OPS.includes(op)) {
      fail("Q001", `Q001 未知运算符 \`${opToken.text}\``, tokenPosition(opToken, this.blockStartLine, this.snippet), ["=", "!=", "in"]);
    }
    const value = this.parseValue();
    const valueToken = this.tokens[this.cursor - 1] ?? opToken;
    this.checkOperator(fieldToken.text, fieldType, op, opToken);
    this.checkValue(fieldToken.text, fieldType, op, value, valueToken);
    const predicate: PredNode = {
      kind: "pred",
      field: fieldToken.text,
      fieldType,
      op,
      value,
      line: fieldToken.line,
      col: fieldToken.col,
      offset: fieldToken.offset,
    };
    this.predicates.push(predicate);
    return predicate;
  }

  private parseValue(): QueryValue {
    const token = this.peek();
    if (token === undefined) {
      fail("Q003", "Q003 运算符后缺值", this.whereAnchor);
    }
    if (token.kind === "string") {
      this.cursor += 1;
      return { kind: "string", value: token.text };
    }
    if (token.kind === "date") {
      this.cursor += 1;
      return { kind: "date", value: token.text };
    }
    if (token.kind === "number") {
      this.cursor += 1;
      return { kind: "number", value: Number(token.text) };
    }
    if (token.kind === "ident" && (token.text === "true" || token.text === "false")) {
      this.cursor += 1;
      return { kind: "boolean", value: token.text === "true" };
    }
    if (token.kind === "ident" && (CALL_NAMES as readonly string[]).includes(token.text)) {
      this.cursor += 1;
      const open = this.next();
      const close = this.next();
      if (
        open === undefined ||
        open.kind !== "punct" ||
        open.text !== "(" ||
        close === undefined ||
        close.kind !== "punct" ||
        close.text !== ")"
      ) {
        fail("Q001", `Q001 函数 \`${token.text}\` 必须写成 \`${token.text}()\``, tokenPosition(token, this.blockStartLine, this.snippet));
      }
      return { kind: "call", name: token.text as CallValue["name"] };
    }
    if (token.kind === "punct" && token.text === "[") {
      this.cursor += 1;
      const items: QueryValue[] = [];
      if (this.peek() !== undefined && this.peek()?.kind === "punct" && this.peek()?.text === "]") {
        this.cursor += 1;
        return { kind: "list", items };
      }
      for (;;) {
        items.push(this.parseValue());
        const separator = this.next();
        if (separator === undefined) {
          fail("Q003", "Q003 列表未闭合", tokenPosition(token, this.blockStartLine, this.snippet));
        }
        if (separator.kind === "punct" && separator.text === "]") {
          break;
        }
        if (!(separator.kind === "punct" && separator.text === ",")) {
          fail("Q003", "Q003 列表元素之间必须是逗号", tokenPosition(separator, this.blockStartLine, this.snippet));
        }
      }
      return { kind: "list", items };
    }
    // C-05 §7.2：裸词值按 Q003 拒绝，不静默兼容。
    if (token.kind === "ident") {
      fail(
        "Q003",
        `Q003 裸词值 \`${token.text}\` 不被接受：字符串值必须双引号（C-05 §7.2）`,
        tokenPosition(token, this.blockStartLine, this.snippet),
        ["需加引号"],
      );
    }
    fail("Q003", `Q003 值字面量不合法 \`${token.text}\``, tokenPosition(token, this.blockStartLine, this.snippet), ["需加引号"]);
  }

  private checkOperator(field: string, fieldType: FieldType, op: CompareOp, opToken: Token): void {
    if (op === "contains" && (fieldType === "number" || fieldType === "date" || fieldType === "number[]")) {
      fail(
        "Q002",
        `Q002 运算符 \`contains\` 不能用于 ${fieldType} 字段 \`${field}\``,
        tokenPosition(opToken, this.blockStartLine, this.snippet),
        legalOperators(fieldType),
      );
    }
    if (
      (op === ">" || op === ">=" || op === "<" || op === "<=") &&
      (fieldType === "string[]" || fieldType === "number[]")
    ) {
      fail(
        "Q002",
        `Q002 运算符 \`${op}\` 不能用于 ${fieldType} 字段 \`${field}\``,
        tokenPosition(opToken, this.blockStartLine, this.snippet),
        legalOperators(fieldType),
      );
    }
  }

  private checkValue(field: string, fieldType: FieldType, op: CompareOp, value: QueryValue, valueToken: Token): void {
    const position = tokenPosition(valueToken, this.blockStartLine, this.snippet);
    if (op === "in") {
      if (value.kind !== "list") {
        fail("Q003", `Q003 \`in\` 的值必须是列表`, position, ["in [\"a\", \"b\"]"]);
      }
      for (const item of value.items) {
        if (item.kind === "call") {
          continue;
        }
        if (item.kind === "list") {
          fail("Q003", `Q003 \`in\` 列表里不能再嵌套列表`, position, ["扁平列表"]);
        }
        if (!scalarMatchesType(item.kind, item.value, fieldType)) {
          fail("Q003", `Q003 \`in\` 列表元素类型与 \`${field}\`(${fieldType}) 不符：${describeValue(item)}`, position, typeHint(fieldType));
        }
      }
      return;
    }
    if (value.kind === "call") {
      if (fieldType !== "date") {
        fail("Q003", `Q003 函数 \`${value.name}()\` 只能用于 date 字段，\`${field}\` 是 ${fieldType}`, position, ["today()", "startofweek()", "startofmonth()", "now()"]);
      }
      return;
    }
    if (fieldType === "number") {
      if (value.kind !== "number") {
        fail("Q003", `Q003 值类型不符：\`${field}\`(number) 收到 ${describeValue(value)}`, position, typeHint(fieldType));
      }
      return;
    }
    if (fieldType === "date") {
      const ok =
        value.kind === "date" ||
        (value.kind === "string" && typeof value.value === "string" && DATE_PATTERN.test(value.value)) ||
        value.kind === "list";
      if (!ok) {
        fail("Q003", `Q003 值类型不符：\`${field}\`(date) 收到 ${describeValue(value)}`, position, typeHint(fieldType));
      }
      return;
    }
    if (fieldType === "string") {
      if (value.kind !== "string") {
        fail("Q003", `Q003 值类型不符：\`${field}\`(string) 收到 ${describeValue(value)}`, position, typeHint(fieldType));
      }
      return;
    }
    if (fieldType === "string[]") {
      if (value.kind === "string") {
        return;
      }
      if (value.kind === "list") {
        for (const item of value.items) {
          if (item.kind !== "string") {
            fail("Q003", `Q003 \`${field}\`(string[]) 的列表元素必须是字符串`, position, typeHint(fieldType));
          }
        }
        return;
      }
      fail("Q003", `Q003 值类型不符：\`${field}\`(string[]) 收到 ${describeValue(value)}`, position, typeHint(fieldType));
      return;
    }
    // number[]
    if (value.kind === "number") {
      return;
    }
    if (value.kind === "list") {
      for (const item of value.items) {
        if (item.kind !== "number") {
          fail("Q003", `Q003 \`${field}\`(number[]) 的列表元素必须是数字`, position, typeHint(fieldType));
        }
      }
      return;
    }
    fail("Q003", `Q003 值类型不符：\`${field}\`(number[]) 收到 ${describeValue(value)}`, position, typeHint(fieldType));
  }
}

/** `in` 列表元素与字段类型是否匹配。 */
function scalarMatchesType(kind: "string" | "number" | "date" | "boolean", value: string | number | boolean, fieldType: FieldType): boolean {
  if (fieldType === "number" || fieldType === "number[]") {
    return kind === "number";
  }
  if (fieldType === "string" || fieldType === "string[]") {
    return kind === "string";
  }
  if (fieldType === "date") {
    return kind === "date" || (kind === "string" && typeof value === "string" && DATE_PATTERN.test(value));
  }
  return false;
}

function describeValue(value: QueryValue): string {
  switch (value.kind) {
    case "string":
      return `字符串 "${value.value}"`;
    case "number":
      return `数字 ${value.value}`;
    case "date":
      return `日期 ${value.value}`;
    case "boolean":
      return `布尔 ${String(value.value)}`;
    case "list":
      return `列表（${value.items.length} 项）`;
    case "call":
      return `函数 ${value.name}()`;
  }
}

function collectPredicates(expr: ExprNode): PredNode[] {
  if (expr.kind === "pred") {
    return [expr];
  }
  if (expr.kind === "not") {
    return collectPredicates(expr.operand);
  }
  return [...collectPredicates(expr.left), ...collectPredicates(expr.right)];
}

interface ClauseContext {
  ast: {
    from?: string;
    where?: ExprNode;
    sort?: SortKey[];
    limit?: number;
    sum?: string[];
  };
  fromToken?: Token;
  whereToken?: Token;
  lastSortToken?: Token;
  explicitSortFields: string[];
  predicateCount: number;
  predicateFields: string[];
}

function parseFrom(tokens: Token[], context: ClauseContext, blockStartLine: number, snippet: string): void {
  if (tokens.length < 2) {
    fail("Q003", "Q003 from 后缺字符串", tokenPosition(tokens[0] as Token, blockStartLine, snippet));
  }
  const value = tokens[1] as Token;
  if (value.kind !== "string") {
    fail("Q003", `Q003 from 的值必须是双引号字符串`, tokenPosition(value, blockStartLine, snippet));
  }
  if (tokens.length > 2) {
    fail("Q001", "Q001 from 子句有多余 token", tokenPosition(tokens[2] as Token, blockStartLine, snippet));
  }
  context.ast.from = value.text;
  context.fromToken = tokens[0] as Token;
}

function parseWhere(tokens: Token[], context: ClauseContext, blockStartLine: number, snippet: string): void {
  const keyword = tokens[0] as Token;
  const anchor = tokenPosition(keyword, blockStartLine, snippet);
  const parser = new ExpressionParser(tokens.slice(1), blockStartLine, snippet, anchor);
  const expr = parser.parse();
  context.ast.where = expr;
  context.whereToken = keyword;
  const predicates = parser.predicateNodes();
  context.predicateCount = predicates.length;
  context.predicateFields = predicates.map((predicate) => predicate.field);
}

function parseSort(tokens: Token[], context: ClauseContext, blockStartLine: number, snippet: string): void {
  if (tokens.length < 2) {
    fail("Q001", "Q001 sort 后缺字段", tokenPosition(tokens[0] as Token, blockStartLine, snippet));
  }
  const keys: SortKey[] = [];
  let cursor = 1;
  while (cursor < tokens.length) {
    const fieldToken = tokens[cursor];
    if (fieldToken === undefined || fieldToken.kind !== "ident") {
      const position = fieldToken === undefined ? tokenPosition(tokens[0] as Token, blockStartLine, snippet) : tokenPosition(fieldToken, blockStartLine, snippet);
      fail("Q001", "Q001 sort 的键必须是字段名", position);
    }
    if (FIELD_TYPES[fieldToken.text] === undefined) {
      fail("Q001", `Q001 未知排序字段 \`${fieldToken.text}\``, tokenPosition(fieldToken, blockStartLine, snippet), suggestFieldNames(fieldToken.text, KNOWN_FIELDS));
    }
    cursor += 1;
    let dir: SortDir = "asc";
    const maybeDir = tokens[cursor];
    if (maybeDir !== undefined && maybeDir.kind === "ident") {
      if (maybeDir.text !== "asc" && maybeDir.text !== "desc") {
        fail(
          "Q006",
          `Q006 排序方向只能是 asc/desc，收到 \`${maybeDir.text}\``,
          tokenPosition(maybeDir, blockStartLine, snippet),
          ["asc", "desc"],
        );
      }
      dir = maybeDir.text as SortDir;
      cursor += 1;
    }
    keys.push({ field: fieldToken.text, dir });
    context.explicitSortFields.push(fieldToken.text);
    context.lastSortToken = fieldToken;
    const separator = tokens[cursor];
    if (separator === undefined) {
      break;
    }
    if (!(separator.kind === "punct" && separator.text === ",")) {
      fail("Q001", "Q001 sort 的键之间必须是逗号", tokenPosition(separator, blockStartLine, snippet));
    }
    cursor += 1;
  }
  if (keys.length === 0) {
    fail("Q001", "Q001 sort 后缺字段", tokenPosition(tokens[0] as Token, blockStartLine, snippet));
  }
  if (keys.length > 4) {
    const position = tokenPosition(tokens[0] as Token, blockStartLine, snippet);
    fail("Q005", `Q005 sort 项数超上限：observed=${keys.length} limit=4`, position, ["上限 4"]);
  }
  context.ast.sort = keys;
}

function parseLimit(tokens: Token[], context: ClauseContext, blockStartLine: number, snippet: string): void {
  const keyword = tokens[0] as Token;
  if (tokens.length < 2) {
    fail("Q003", "Q003 limit 后缺整数", tokenPosition(keyword, blockStartLine, snippet));
  }
  const value = tokens[1] as Token;
  if (value.kind !== "number" || value.text.includes(".")) {
    fail("Q003", `Q003 limit 必须是整数`, tokenPosition(value, blockStartLine, snippet));
  }
  if (tokens.length > 2) {
    fail("Q001", "Q001 limit 子句有多余 token", tokenPosition(tokens[2] as Token, blockStartLine, snippet));
  }
  const limit = Number(value.text);
  const limitCap = COMPLEXITY_LIMITS.maxLimit;
  if (limit < 1 || limit > limitCap) {
    fail(
      "Q005",
      `Q005 limit 超上限：observed=${limit} limit=${limitCap}`,
      tokenPosition(value, blockStartLine, snippet),
      [`上限 ${limitCap}`],
    );
  }
  context.ast.limit = limit;
}

function parseSum(tokens: Token[], context: ClauseContext, blockStartLine: number, snippet: string): void {
  if (tokens.length < 2) {
    fail("Q001", "Q001 sum 后缺字段", tokenPosition(tokens[0] as Token, blockStartLine, snippet));
  }
  const fields: string[] = [];
  let cursor = 1;
  while (cursor < tokens.length) {
    const fieldToken = tokens[cursor];
    if (fieldToken === undefined || fieldToken.kind !== "ident") {
      const position = fieldToken === undefined ? tokenPosition(tokens[0] as Token, blockStartLine, snippet) : tokenPosition(fieldToken, blockStartLine, snippet);
      fail("Q001", "Q001 sum 的项必须是字段名", position);
    }
    const fieldType = FIELD_TYPES[fieldToken.text];
    if (fieldType === undefined) {
      fail("Q001", `Q001 未知 sum 字段 \`${fieldToken.text}\``, tokenPosition(fieldToken, blockStartLine, snippet), suggestFieldNames(fieldToken.text, KNOWN_FIELDS));
    }
    if (fieldType !== "number") {
      fail(
        "Q002",
        `Q002 sum 只接受 number 字段，\`${fieldToken.text}\` 是 ${fieldType}`,
        tokenPosition(fieldToken, blockStartLine, snippet),
        ["estimate_min", "rating", "amount"],
      );
    }
    fields.push(fieldToken.text);
    cursor += 1;
    const separator = tokens[cursor];
    if (separator === undefined) {
      break;
    }
    if (!(separator.kind === "punct" && separator.text === ",")) {
      fail("Q001", "Q001 sum 的项之间必须是逗号", tokenPosition(separator, blockStartLine, snippet));
    }
    cursor += 1;
  }
  if (fields.length > COMPLEXITY_LIMITS.maxSum) {
    fail(
      "Q005",
      `Q005 sum 项数超上限：observed=${fields.length} limit=${COMPLEXITY_LIMITS.maxSum}`,
      tokenPosition(tokens[0] as Token, blockStartLine, snippet),
      [`上限 ${COMPLEXITY_LIMITS.maxSum}`],
    );
  }
  context.ast.sum = fields;
}

function validateComplexity(
  context: ClauseContext,
  options: ParseOptions,
  blockStartLine: number,
  snippetOf: (line: number) => string,
): void {
  const n = options.n ?? 10000;
  const maxProduct = options.maxProduct ?? COMPLEXITY_LIMITS.maxProduct;
  const maxFields = options.maxFields ?? COMPLEXITY_LIMITS.maxFields;
  const maxPredicates = options.maxPredicates ?? COMPLEXITY_LIMITS.maxPredicates;
  const maxN = options.maxN ?? COMPLEXITY_LIMITS.maxN;

  const fields = new Set<string>([...context.predicateFields, ...context.explicitSortFields]);
  const f = fields.size;
  const anchorToken = context.lastSortToken ?? context.whereToken ?? context.fromToken;
  // 错误卡要画源码行：Q005 的 snippet 取锚点 token 所在行（P-19 动作 4）。
  const anchor =
    anchorToken === undefined
      ? { line: 1, col: 1, offset: 0, length: 1, snippet: snippetOf(1), blockStartLine }
      : tokenPosition(anchorToken, blockStartLine, snippetOf(anchorToken.line));

  if (context.predicateCount > maxPredicates) {
    fail("Q005", `Q005 谓词数超上限：observed=${context.predicateCount} limit=${maxPredicates}`, anchor, [`上限 ${maxPredicates}`]);
  }
  if (f > maxFields) {
    fail("Q005", `Q005 谓词字段数超上限：observed=${f} limit=${maxFields}`, anchor, [`上限 ${maxFields}`]);
  }
  if (n > maxN) {
    fail("Q005", `Q005 文件数超上限：observed=${n} limit=${maxN}`, anchor, [`上限 ${maxN}`]);
  }
  if (n * f > maxProduct) {
    fail("Q005", `Q005 复杂度超上限：observed=${n * f} limit=${maxProduct}（n=${n}, f=${f}）`, anchor, [`上限 ${maxProduct}`]);
  }
}

/**
 * 解析一个查询块。`blockStartLine` = 块起始行（默认 1）；错误对象里带块内行号与该起始行。
 */
export function parseQuery(text: string, blockStartLine: number = 1, options: ParseOptions = {}): ParseResult {
  const context: ClauseContext = {
    ast: {},
    explicitSortFields: [],
    predicateCount: 0,
    predicateFields: [],
  };
  let lastClause = -1;
  let offset = 0;
  const rawLines = text.split("\n");
  const lineTexts = new Map<number, string>();
  let firstClauseToken: Token | undefined;
  let firstClauseSnippet = "";
  try {
    for (let index = 0; index < rawLines.length; index += 1) {
      const rawLine = rawLines[index] ?? "";
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      lineTexts.set(index + 1, line);
      if (line.trim().length > 0) {
        const tokens = tokenizeLine(line, index + 1, offset, blockStartLine);
        const keyword = tokens[0] as Token;
        if (keyword.kind !== "ident") {
          fail("Q001", "Q001 子句名缺失", tokenPosition(keyword, blockStartLine, line));
        }
        const clauseIndex = CLAUSES.indexOf(keyword.text as ClauseName);
        if (clauseIndex === -1) {
          fail("Q001", `Q001 未知子句 \`${keyword.text}\``, tokenPosition(keyword, blockStartLine, line));
        }
        if (clauseIndex <= lastClause) {
          fail(
            "Q001",
            `Q001 子句顺序错误或重复：\`${keyword.text}\`（五子句固定 from→where→sort→limit→sum，各至多 1 次）`,
            tokenPosition(keyword, blockStartLine, line),
          );
        }
        lastClause = clauseIndex;
        if (firstClauseToken === undefined) {
          firstClauseToken = keyword;
          firstClauseSnippet = line;
        }
        switch (keyword.text as ClauseName) {
          case "from":
            parseFrom(tokens, context, blockStartLine, line);
            break;
          case "where":
            parseWhere(tokens, context, blockStartLine, line);
            break;
          case "sort":
            parseSort(tokens, context, blockStartLine, line);
            break;
          case "limit":
            parseLimit(tokens, context, blockStartLine, line);
            break;
          case "sum":
            parseSum(tokens, context, blockStartLine, line);
            break;
        }
      }
      offset += rawLine.length + 1;
    }
    if (context.ast.from === undefined) {
      if (firstClauseToken !== undefined) {
        fail("Q001", "Q001 查询块必须以 from 开头", tokenPosition(firstClauseToken, blockStartLine, firstClauseSnippet));
      }
      context.ast.from = "";
    }
    validateComplexity(context, options, blockStartLine, (line) => lineTexts.get(line) ?? "");
    const ast: Ast = {
      from: context.ast.from ?? "",
      sort: context.ast.sort ?? [{ field: "file.path", dir: "asc" }],
      limit: context.ast.limit ?? 200,
      sum: context.ast.sum ?? [],
    };
    if (context.ast.where !== undefined) {
      ast.where = context.ast.where;
    }
    return { ast };
  } catch (error) {
    if (error instanceof ParseFailure) {
      return { error: error.error };
    }
    throw error;
  }
}

/** 导出给 evaluate / 证据脚本：谓词列表（含 not/括号内的谓词）。 */
export function collectQueryPredicates(expr: ExprNode): PredNode[] {
  return collectPredicates(expr);
}
