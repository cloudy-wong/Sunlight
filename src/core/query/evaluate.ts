/**
 * 本地求值（P-10 动作 5 / C-05 §3 复杂度预算）。
 *
 * 计划：先取等值谓词（`=`）命中倒排集的交集 `C`，只对 `C` 逐条判剩余谓词与排序；
 * `evalStats.visited = |C| ≤ n`，10k 全扫才会 =10000。没有等值谓词时才退化为候选集=全库。
 * 排序键：`due`/`start` 等 date 字段解析失败 → `sortKey=null`，该行排最后且不抛异常（边界表）。
 */
import { FIELD_TYPES, collectQueryPredicates, parseQuery, type Ast, type ExprNode, type ParseOptions, type PredNode, type QueryValue, type SortKey } from "./parser";
import type { QueryError } from "./errors";
import type { VaultIndex } from "../index/vault-index";

export interface EvalRow {
  path: string;
  frontmatter: Record<string, unknown> | null;
  fields: Record<string, unknown[]>;
}

export interface EvalStats {
  /** 实际访问（逐条判剩余谓词）的候选集大小 = |C|。 */
  visited: number;
  candidates: number;
  matched: number;
}

export interface EvalResult {
  rows: EvalRow[];
  evalStats: EvalStats;
  ms: number;
  sums: Record<string, number>;
  error?: QueryError;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const EMPTY_STATS: EvalStats = { visited: 0, candidates: 0, matched: 0 };

/** C-01 §2 日期合法域（0001-01-01…9999-12-31）：`2026-13-45` 形状对但日期非法。 */
export function isValidLocalDate(text: string): boolean {
  if (!DATE_PATTERN.test(text)) {
    return false;
  }
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(5, 7));
  const day = Number(text.slice(8, 10));
  if (year < 1) {
    return false;
  }
  if (month < 1 || month > 12) {
    return false;
  }
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  return day >= 1 && day <= daysInMonth;
}

/** 本地日期（YYYY-MM-DD），C-01 §1 的日期口径。 */
export function localDateString(ms: number = Date.now()): string {
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function resolveCall(name: string, nowMs: number): unknown {
  switch (name) {
    case "now":
      return new Date(nowMs).toISOString();
    case "today": {
      return localDateString(nowMs);
    }
    case "startofweek": {
      const date = new Date(nowMs);
      const day = (date.getDay() + 6) % 7; // 周一 = 0
      return localDateString(nowMs - day * 86_400_000);
    }
    case "startofmonth": {
      const date = new Date(nowMs);
      const pad = (value: number): string => String(value).padStart(2, "0");
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-01`;
    }
    default:
      return undefined;
  }
}

function scalarOf(value: QueryValue, nowMs: number): unknown {
  switch (value.kind) {
    case "string":
    case "number":
    case "date":
    case "boolean":
      return value.value;
    case "call":
      return resolveCall(value.name, nowMs);
    case "list":
      return value.items.map((item) => scalarOf(item, nowMs));
  }
}

function looseEqual(left: unknown, right: unknown): boolean {
  if (typeof left === "number" && typeof right === "number") {
    return left === right;
  }
  if (typeof left === "boolean" || typeof right === "boolean") {
    return String(left).toLowerCase() === String(right).toLowerCase();
  }
  return String(left).toLowerCase() === String(right).toLowerCase();
}

function isDateField(field: string): boolean {
  return FIELD_TYPES[field] === "date";
}

function comparable(left: unknown, right: unknown, field: string): number | null {
  if (isDateField(field)) {
    if (typeof left !== "string" || typeof right !== "string") {
      return null;
    }
    if (!isValidLocalDate(left) || !isValidLocalDate(right)) {
      return null;
    }
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  const leftText = String(left).toLowerCase();
  const rightText = String(right).toLowerCase();
  if (leftText === rightText) {
    return 0;
  }
  return leftText < rightText ? -1 : 1;
}

function matchesPredicate(pred: PredNode, fields: Record<string, unknown[]>, nowMs: number): boolean {
  const values = fields[pred.field] ?? [];
  if (pred.op === "in") {
    if (pred.value.kind !== "list") {
      return false;
    }
    const items = pred.value.items.map((item) => scalarOf(item, nowMs));
    return values.some((value) => items.some((item) => looseEqual(value, item)));
  }
  const target = scalarOf(pred.value, nowMs);
  if (pred.op === "contains") {
    if (pred.fieldType === "string[]") {
      return values.some((value) => looseEqual(value, target));
    }
    return values.some((value) => String(value).toLowerCase().includes(String(target).toLowerCase()));
  }
  if (pred.op === "=") {
    return values.some((value) => looseEqual(value, target));
  }
  if (pred.op === "!=") {
    return !values.some((value) => looseEqual(value, target));
  }
  if (values.length === 0) {
    return false;
  }
  const order = comparable(values[0], target, pred.field);
  if (order === null) {
    return false;
  }
  switch (pred.op) {
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    default:
      return false;
  }
}

function matchesExpr(expr: ExprNode, fields: Record<string, unknown[]>, nowMs: number): boolean {
  if (expr.kind === "pred") {
    return matchesPredicate(expr, fields, nowMs);
  }
  if (expr.kind === "not") {
    return !matchesExpr(expr.operand, fields, nowMs);
  }
  if (expr.kind === "and") {
    return matchesExpr(expr.left, fields, nowMs) && matchesExpr(expr.right, fields, nowMs);
  }
  return matchesExpr(expr.left, fields, nowMs) || matchesExpr(expr.right, fields, nowMs);
}

/** 把 AND 链拆成合取项（等值倒排只从顶层 AND 取，OR 组不参与候选集裁剪）。 */
function conjuncts(expr: ExprNode | undefined): ExprNode[] {
  if (expr === undefined) {
    return [];
  }
  if (expr.kind === "and") {
    return [...conjuncts(expr.left), ...conjuncts(expr.right)];
  }
  return [expr];
}

function isEqualityPredicate(expr: ExprNode): expr is PredNode {
  return expr.kind === "pred" && expr.op === "=" && expr.value.kind !== "list" && expr.value.kind !== "call";
}

/** 等值谓词命中集交集；没有任何等值谓词时返回 null（候选集 = 全库）。 */
function equalityCandidates(ast: Ast, index: VaultIndex): Set<string> | null {
  const sets: Array<ReadonlySet<string>> = [];
  for (const conjunct of conjuncts(ast.where)) {
    if (!isEqualityPredicate(conjunct)) {
      continue;
    }
    if (conjunct.value.kind === "list" || conjunct.value.kind === "call") {
      continue;
    }
    const value = conjunct.value.value;
    const hit = index.fieldIndex.get(conjunct.field, value);
    if (hit.size === 0) {
      return new Set<string>();
    }
    sets.push(hit);
  }
  if (sets.length === 0) {
    return null;
  }
  sets.sort((left, right) => left.size - right.size);
  const base = new Set<string>(sets[0] as ReadonlySet<string>);
  for (let index = 1; index < sets.length; index += 1) {
    const next = sets[index] as ReadonlySet<string>;
    for (const path of base) {
      if (!next.has(path)) {
        base.delete(path);
      }
    }
    if (base.size === 0) {
      return base;
    }
  }
  return base;
}

/** 排序键；date 字段非法 → null（排最后）。`file.*` 取自路径。 */
export function sortKeyOf(row: EvalRow, field: string): unknown {
  if (field === "file.path") {
    return row.path;
  }
  if (field === "file.name") {
    const name = row.path.split("/").pop() ?? row.path;
    return name.replace(/\.md$/i, "");
  }
  if (field === "file.folder") {
    const segments = row.path.split("/");
    return segments.length > 1 ? segments.slice(0, -1).join("/") : "";
  }
  if (field === "file.mtime") {
    return null;
  }
  const raw = row.fields[field];
  if (raw === undefined || raw.length === 0) {
    return null;
  }
  const value = raw[0];
  if (isDateField(field)) {
    return typeof value === "string" && isValidLocalDate(value) ? value : null;
  }
  return value;
}

function compareRows(left: EvalRow, right: EvalRow, keys: SortKey[]): number {
  for (const key of keys) {
    const a = sortKeyOf(left, key.field);
    const b = sortKeyOf(right, key.field);
    if (a === null && b === null) {
      continue;
    }
    // 非法/缺失排序键恒排最后，不随方向翻转（边界表：due 2026-13-45 排最后）。
    if (a === null) {
      return 1;
    }
    if (b === null) {
      return -1;
    }
    const order = comparable(a, b, key.field);
    if (order === null) {
      continue;
    }
    if (order !== 0) {
      return key.dir === "desc" ? -order : order;
    }
  }
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

function sumRows(rows: EvalRow[], fields: string[]): Record<string, number> {
  const sums: Record<string, number> = {};
  for (const field of fields) {
    let total = 0;
    for (const row of rows) {
      const raw = row.fields[field];
      const value = raw?.[0];
      if (typeof value === "number" && Number.isFinite(value)) {
        total += value;
      }
    }
    sums[field] = total;
  }
  return sums;
}

/** 对一个已解析 AST 求值；`evalStats.visited` = 候选集大小。 */
export function evaluate(ast: Ast, index: VaultIndex, nowMs: number = Date.now()): EvalResult {
  const startedAt = Date.now();
  const candidates = equalityCandidates(ast, index);
  const paths = candidates === null ? index.paths() : [...candidates];
  const rows: EvalRow[] = [];
  let visited = 0;
  for (const path of paths) {
    visited += 1;
    const entry = index.get(path);
    if (entry === undefined || entry.bad || entry.frontmatter === null) {
      continue;
    }
    if (ast.where !== undefined && !matchesExpr(ast.where, entry.fields, nowMs)) {
      continue;
    }
    rows.push({ path, frontmatter: entry.frontmatter, fields: entry.fields });
  }
  const sums = sumRows(rows, ast.sum);
  rows.sort((left, right) => compareRows(left, right, ast.sort));
  const limited = rows.slice(0, ast.limit);
  return {
    rows: limited,
    evalStats: { visited, candidates: paths.length, matched: rows.length },
    ms: Date.now() - startedAt,
    sums,
  };
}

/** 解析 + 求值；解析失败时 `evalStats.visited=0`（边界表：未知字段 Q001 不求值）。 */
export function evaluateQuery(
  source: string,
  index: VaultIndex,
  blockStartLine: number = 1,
  options: ParseOptions = {},
): EvalResult {
  const parsed = parseQuery(source, blockStartLine, options);
  if ("error" in parsed) {
    return { rows: [], evalStats: { ...EMPTY_STATS }, ms: 0, sums: {}, error: parsed.error };
  }
  return evaluate(parsed.ast, index);
}

/** 线性扫描版（A5 对拍基线）：逐条判全部谓词，不走倒排。 */
export function evaluateLinear(ast: Ast, index: VaultIndex, nowMs: number = Date.now()): EvalRow[] {
  const rows: EvalRow[] = [];
  for (const path of index.paths()) {
    const entry = index.get(path);
    if (entry === undefined || entry.bad || entry.frontmatter === null) {
      continue;
    }
    if (ast.where !== undefined && !matchesExpr(ast.where, entry.fields, nowMs)) {
      continue;
    }
    rows.push({ path, frontmatter: entry.frontmatter, fields: entry.fields });
  }
  rows.sort((left, right) => compareRows(left, right, ast.sort));
  return rows.slice(0, ast.limit);
}

/** 谓词列表（诊断用）。 */
export function predicatesOf(expr: ExprNode): PredNode[] {
  return collectQueryPredicates(expr);
}
