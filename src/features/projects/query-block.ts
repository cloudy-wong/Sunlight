/**
 * P-32 · F5 全库待办查询块（复用 P-19 的 `sunlight-query` 处理器口径，不新增 UI 注册）。
 *
 * 本文件只做两件事：
 *  1) 把 `from … where status not in (done,cancelled) sort priority asc, due asc limit 200`
 *     翻译成 C-05 语法（`not status in ["done","cancelled"]`），走现有 `parser.ts` + `compile-base.ts`
 *     编译成 `.base`；语法错误原样返回 `Q001–Q006`（含 line/column/length/offset）。
 *  2) 把聚合结果渲染成 Markdown 摘要（总数行 + 4 个优先级分组行 + 未归属段），供「全库待办」笔记使用。
 *
 * 为什么不在本文件注册代码块处理器：`src/main.ts` 已冻结（115 行）；全库待办的表格渲染复用
 * 现有 `sunlight-query` 注册（P-19 的 `query-block-live.ts`），本文件只产出查询源码与摘要。
 */
import { compileBase } from "../../core/query/compile-base";
import type { QueryError } from "../../core/query/errors";
import { parseQuery, type Ast } from "../../core/query/parser";
import type { TodoResult } from "./aggregate";

export const TODO_QUERY_NAME = "全库待办";
export const TODO_QUERY_LIMIT = 200;
export const TODO_QUERY_FROM = "";
export const TODO_QUERY_LANGUAGE = "sunlight-query";

export interface TodoQueryOptions {
  from?: string;
  name?: string;
  limit?: number;
  /** 直接给查询源码（错误路径/单测用）；给了就不再拼接默认源码。 */
  source?: string;
}

export interface TodoQueryCompiled {
  ok: true;
  source: string;
  name: string;
  ast: Ast;
  yaml: string;
}

export interface TodoQueryFailed {
  ok: false;
  source: string;
  name: string;
  error: QueryError;
}

export type TodoQueryResult = TodoQueryCompiled | TodoQueryFailed;

/** C-05 §1 五子句固定顺序；`not status in [...]` 等价卡面的 `status not in (done,cancelled)`。 */
export function buildTodoQuerySource(options: TodoQueryOptions = {}): string {
  if (options.source !== undefined) {
    return options.source;
  }
  const from = options.from ?? TODO_QUERY_FROM;
  const limit = options.limit ?? TODO_QUERY_LIMIT;
  return [
    `from "${from.replace(/"/g, '\\"')}"`,
    'where type = "task" and not status in ["done", "cancelled"]',
    "sort priority asc, due asc",
    `limit ${limit}`,
  ].join("\n");
}

/**
 * 编译「全库待办」查询。解析/类型/复杂度错误全部原样返回（`Q001`–`Q006` + 行列定位），
 * 不抛异常、不改 `parser.ts`、不静默降级。
 */
export function compileTodoQuery(options: TodoQueryOptions = {}): TodoQueryResult {
  const source = buildTodoQuerySource(options);
  const name = options.name ?? TODO_QUERY_NAME;
  const parsed = parseQuery(source, 1);
  if ("error" in parsed) {
    return { ok: false, source, name, error: parsed.error };
  }
  const compiled = compileBase(parsed.ast, name);
  if (!compiled.ok) {
    // compileBase 只会在 limit 非非负整数时失败；保持与 Q005 同一提示口径。
    const error: QueryError = {
      code: "Q005",
      message: `Q005 .base 编译失败：${compiled.reason}`,
      line: 1,
      column: 1,
      col: 1,
      length: 1,
      offset: 0,
      blockStartLine: 1,
      snippet: source.split("\n")[0] ?? "",
      hint: [],
    };
    return { ok: false, source, name, error };
  }
  return { ok: true, source, name, ast: parsed.ast, yaml: compiled.yaml };
}

/** 摘要行：总数行 + 四个优先级分组行（m1 的人机交接口径）。 */
export function todoSummaryLines(result: Pick<TodoResult, "total" | "groups" | "unassignedCount">): string[] {
  const lines = [`- 总数：${result.total}`];
  for (const group of result.groups) {
    lines.push(`- ${group.key}：${group.count}`);
  }
  lines.push(`- 未归属：${result.unassignedCount}`);
  return lines;
}

function codeLabel(codes: readonly string[]): string {
  return codes.length === 0 ? "" : codes.join(", ");
}

/**
 * 生成「全库待办」Markdown 笔记：摘要 + ```sunlight-query 查询块（表格由 P-19 的 live 处理器渲染）。
 * 查询块的 `from` 与聚合的 roots 保持同一范围，避免「摘要与表格对不上」。
 */
export function renderTodoNote(result: TodoResult, options: TodoQueryOptions & { title?: string } = {}): string {
  const compiled = compileTodoQuery(options);
  const title = options.title ?? `${TODO_QUERY_NAME} · ${result.groupBy === "priority" ? "优先级" : "截止日"}`;
  const lines: string[] = [`# ${title}`, "", ...todoSummaryLines(result), ""];
  if (!compiled.ok) {
    lines.push(`> 查询块编译失败：${compiled.error.code} 第${compiled.error.line}行第${compiled.error.column}列`, "");
    return `${lines.join("\n")}\n`;
  }
  lines.push(`\`\`\`${TODO_QUERY_LANGUAGE}`, compiled.source, "```", "");
  if (result.unassignedCount > 0) {
    lines.push(`## 未归属（${result.unassignedCount}）`, "");
    if (result.codes.some((code) => code.code === "ORPHAN_PROJECT")) {
      lines.push("以下任务的 `project` 链接解析不到项目笔记：", "");
    }
    lines.push("| 路径 | 优先级 | due | project | 错误码 |", "|---|---|---|---|---|");
    const shown = result.unassignedRows.slice(0, 20);
    for (const row of shown) {
      const codes = row.codes.length > 0 ? codeLabel(row.codes) : "—";
      const project = row.projectRaw === null ? "（无链接）" : row.projectRaw;
      lines.push(`| ${row.path} | ${row.priority} | ${row.due === "" ? "—" : row.due} | ${project} | ${codes} |`);
    }
    if (result.unassignedRows.length > shown.length) {
      lines.push(`| … | | | 还有 ${result.unassignedRows.length - shown.length} 条未归属 | 见 aggregate.json |`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

/** 证据/单测用：查询块的稳定描述（不含时间）。 */
export function describeTodoQuery(result: TodoQueryResult): Record<string, unknown> {
  if (!result.ok) {
    return {
      ok: false,
      name: result.name,
      source: result.source,
      error: {
        code: result.error.code,
        line: result.error.line,
        column: result.error.column,
        length: result.error.length,
        message: result.error.message,
      },
    };
  }
  return { ok: true, name: result.name, source: result.source, yaml: result.yaml };
}
