/**
 * 查询块错误码（C-05 §4 / P-10 动作 4）。
 *
 * 码表固定 Q001–Q006，本卡不自增码。返回结构按 C-05 §4 的 8 个键，
 * 另带 `col` 别名：P-10 A3 与卡片接口契约写 `{line,col,offset}`，C-05 §6 写 `column`，
 * 两者同值并存，避免断言与契约二选一（差异记入 QA/P-10/run.log）。
 */

export type QueryErrorCode = "Q001" | "Q002" | "Q003" | "Q004" | "Q005" | "Q006";

export const QUERY_ERROR_CODES: readonly QueryErrorCode[] = ["Q001", "Q002", "Q003", "Q004", "Q005", "Q006"];

/** 码 → 默认文案前缀（具体细节由调用点补充）。 */
export const QUERY_ERROR_LABELS: Readonly<Record<QueryErrorCode, string>> = {
  Q001: "未知字段或子句顺序错误",
  Q002: "运算符与字段类型不配",
  Q003: "值字面量与字段类型不符",
  Q004: "引号到行尾未闭合",
  Q005: "复杂度超上限",
  Q006: "排序方向不是 asc/desc",
};

export interface QueryError {
  code: QueryErrorCode;
  message: string;
  /** 块内 1-based 行。 */
  line: number;
  /** 1-based 列（UTF-16 码元）。 */
  column: number;
  /** `column` 的别名（卡片 A3 的 `line/col/offset` 口径）。 */
  col: number;
  length: number;
  /** 块内 0-based 偏移。 */
  offset: number;
  /** 查询块起始行（``` 行占 1 行；编辑器绝对行 = blockStartLine + line）。 */
  blockStartLine: number;
  snippet: string;
  /**
   * 修复提示（P-19 卡片 §3 的错误结构要求）。Q001 = 候选字段名，Q002 = 该字段类型的合法运算符，
   * Q003 = 期望类型 / `需加引号`，Q005 = `上限 N`，Q006 = `asc`/`desc`；无提示时为空数组。
   */
  hint: string[];
}

export interface ErrorPosition {
  line: number;
  col: number;
  offset: number;
  length?: number;
  snippet?: string;
  blockStartLine?: number;
  hint?: string[];
}

/** 固定 8 键 + `col` 别名 + `hint`，禁止漏键。 */
export function makeQueryError(code: QueryErrorCode, message: string, position: ErrorPosition): QueryError {
  return {
    code,
    message,
    line: position.line,
    column: position.col,
    col: position.col,
    length: position.length ?? 1,
    offset: position.offset,
    blockStartLine: position.blockStartLine ?? 1,
    snippet: position.snippet ?? "",
    hint: position.hint ?? [],
  };
}

/** 编辑距离（Levenshtein）：Q001 的候选字段名按它排序。 */
export function editDistance(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  const rows = left.length + 1;
  const cols = right.length + 1;
  let previous = Array.from({ length: cols }, (_item, index) => index);
  for (let row = 1; row < rows; row += 1) {
    const current = [row];
    for (let col = 1; col < cols; col += 1) {
      const cost = left[row - 1] === right[col - 1] ? 0 : 1;
      current[col] = Math.min(
        (current[col - 1] as number) + 1,
        (previous[col] as number) + 1,
        (previous[col - 1] as number) + cost,
      );
    }
    previous = current;
  }
  return previous[cols - 1] as number;
}

/**
 * Q001 的候选字段名：与未知字段编辑距离 ≤3 的最近 2 个（同距离按字母序稳定）。
 * 卡片附录给的 `hint:["status","priority"]` 是示意值；这里按字段字典现场算，避免硬编码。
 */
export function suggestFieldNames(unknown: string, known: readonly string[], limit: number = 2): string[] {
  return known
    .map((field) => ({ field, distance: editDistance(unknown.toLowerCase(), field.toLowerCase()) }))
    .filter((item) => item.distance <= 3)
    .sort((left, right) => (left.distance === right.distance ? left.field.localeCompare(right.field) : left.distance - right.distance))
    .slice(0, limit)
    .map((item) => item.field);
}

/** 错误码是否在固定码表内（Q001–Q006）。 */
export function isQueryErrorCode(value: string): value is QueryErrorCode {
  return (QUERY_ERROR_CODES as readonly string[]).includes(value);
}
