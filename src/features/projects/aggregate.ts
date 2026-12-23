import { stringifyUnknown } from "../../core/util/stringify";
/**
 * P-32 · F5 全库待办聚合（C-01 / C-07；只读，不写任何笔记）。
 *
 * 候选集：`S = {n | n.type = "task" ∧ n.status ∉ {done, cancelled}}`（C-01 §2 的 5 值状态机）。
 * 归属：`g(n) = basename(parseProjectLink(n.project))`；无链接或解析失败 → `unassigned`。
 * 排序：`(invalid, rank(priority), valid(due) ? due : +∞, path)`。
 *  - `priority` 缺失按 C-01 默认 `P2`；出现 `P9` 等枚举外值标 `PRIORITY_INVALID`，不参与 P0–P3 分桶；
 *  - `due` 缺失 / 空串保留并排最后（不丢行）；非法日期标 `DUE_INVALID`；
 *  - `project` 有值但解析不到 `type: project` 笔记 → 标 `ORPHAN_PROJECT`，进 unassigned，条数仍计入 total；
 *  - 任一带码的行统一沉底（A4「排序均落在有效行之后」）。
 *
 * 复杂度 O(|S| + k log k)；项目反查表按索引签名缓存，避免每次调用重建（D8-07 的修法）。
 */
import type { VaultIndex } from "../../core/index/vault-index";
import { t } from "../../core/i18n/index";
import {
  PROJECT_PRIORITY_VALUES,
  PROJECT_REQUIRED_FIELD_COUNT,
  isStrictLocalDate,
  parseProjectLink,
  projectCompleteness,
  type ProjectRowCode,
} from "./schema";

export type TodoGroupBy = "priority" | "due";

const TASK_STATUS_VALUES = ["todo", "doing", "blocked", "done", "cancelled"] as const;
const CLOSED_STATUS: ReadonlySet<string> = new Set(["done", "cancelled"]);
const DUE_SENTINEL = "9999-12-31";
const INVALID_PRIORITY_RANK = PROJECT_PRIORITY_VALUES.length + 1;

export interface TodoOptions {
  groupBy?: TodoGroupBy;
  limit?: number;
}

export interface RowCode {
  path: string;
  code: ProjectRowCode;
  field: string;
  raw: unknown;
}

export interface TodoRow {
  path: string;
  /** C-01 默认 `P2`（缺失时）；非法枚举值保留原文。 */
  priority: string;
  priorityRank: number;
  due: string;
  dueValid: boolean;
  project: string | null;
  /** 任务侧 `project` 原值（排错/「未归属」展示用；无链接为 null）。 */
  projectRaw: string | null;
  group: string;
  unassigned: boolean;
  codes: ProjectRowCode[];
  invalid: boolean;
}

export interface TodoGroup {
  key: string;
  label: string;
  count: number;
}

export interface TodoResult {
  total: number;
  returned: number;
  limit: number;
  groupBy: TodoGroupBy;
  groups: TodoGroup[];
  bucketSum: number;
  codes: RowCode[];
  rows: TodoRow[];
  invalidCount: number;
  invalidRows: Array<{ path: string; codes: ProjectRowCode[] }>;
  unassignedCount: number;
  unassignedRows: Array<{
    path: string;
    project: string | null;
    projectRaw: string | null;
    priority: string;
    due: string;
    codes: ProjectRowCode[];
  }>;
  projectCount: number;
  /** 返回行里「同优先级内 due 升序」违例数；0 = 通过（全局 due 不是本卡排序主键）。 */
  dueAscViolations: number;
  /** 带码行是否全部在有效行之后。 */
  invalidLast: boolean;
  completeness: { projects: number; complete: number; rate: number };
  ms: number;
}

interface ProjectResolver {
  byBasename: Map<string, string>;
  byPath: Map<string, string>;
  count: number;
  signature: string;
}

const resolverCache = new WeakMap<VaultIndex, ProjectResolver>();

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/");
  const name = segments[segments.length - 1] ?? normalized;
  return name.replace(/\.md$/i, "");
}

function pathWithoutExt(path: string): string {
  return path.replace(/\.md$/i, "");
}

/** 索引签名：任一重建 / 事件 / 文件数变化都会让反查表失效（P-33 的 epoch 语义在 core 之外的等价实现）。 */
function indexSignature(index: VaultIndex): string {
  return `${index.rebuildCount}:${index.events.length}:${index.size}`;
}

function projectResolver(index: VaultIndex): ProjectResolver {
  const signature = indexSignature(index);
  const cached = resolverCache.get(index);
  if (cached !== undefined && cached.signature === signature) {
    return cached;
  }
  const byBasename = new Map<string, string>();
  const byPath = new Map<string, string>();
  let count = 0;
  for (const path of index.paths()) {
    const entry = index.get(path);
    const frontmatter = entry?.frontmatter;
    if (entry === undefined || entry.bad || frontmatter === null || frontmatter === undefined || frontmatter.type !== "project") {
      continue;
    }
    count += 1;
    const baseKey = basenameOf(path).toLowerCase();
    const pathKey = pathWithoutExt(path).toLowerCase();
    if (!byBasename.has(baseKey)) {
      byBasename.set(baseKey, path);
    }
    byPath.set(pathKey, path);
  }
  const resolver: ProjectResolver = { byBasename, byPath, count, signature };
  resolverCache.set(index, resolver);
  return resolver;
}

function resolveProject(linkTarget: string, linkBasename: string, resolver: ProjectResolver): string | null {
  const byPath = resolver.byPath.get(linkTarget.toLowerCase());
  if (byPath !== undefined) {
    return byPath;
  }
  return resolver.byBasename.get(linkBasename.toLowerCase()) ?? null;
}

function dueSortKey(row: TodoRow): string {
  return row.dueValid && row.due !== "" ? row.due : DUE_SENTINEL;
}

function compareRows(left: TodoRow, right: TodoRow): number {
  if (left.invalid !== right.invalid) {
    return left.invalid ? 1 : -1;
  }
  if (left.priorityRank !== right.priorityRank) {
    return left.priorityRank - right.priorityRank;
  }
  const leftDue = dueSortKey(left);
  const rightDue = dueSortKey(right);
  if (leftDue !== rightDue) {
    return leftDue < rightDue ? -1 : 1;
  }
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

function priorityRankOf(value: string): number {
  const index = PROJECT_PRIORITY_VALUES.indexOf(value as (typeof PROJECT_PRIORITY_VALUES)[number]);
  return index === -1 ? INVALID_PRIORITY_RANK : index;
}

/** 同优先级内 due 升序违例（空/非法 due 视为 +∞；同 due 不比较 path）。 */
function dueAscViolationsOf(rows: TodoRow[]): number {
  let violations = 0;
  let previousPriority: number | null = null;
  let previousDue: string | null = null;
  for (const row of rows) {
    if (row.invalid) {
      continue;
    }
    const due = dueSortKey(row);
    if (previousPriority === row.priorityRank && previousDue !== null && due < previousDue) {
      violations += 1;
    }
    previousPriority = row.priorityRank;
    previousDue = due;
  }
  return violations;
}

function buildGroups(rows: TodoRow[], groupBy: TodoGroupBy): TodoGroup[] {
  if (groupBy === "priority") {
    return PROJECT_PRIORITY_VALUES.map((priority) => ({
      key: priority,
      label: priority,
      count: rows.filter((row) => row.priority === priority && !row.invalid).length,
    }));
  }
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.invalid) {
      continue;
    }
    const key = row.due === "" ? t("features.projects.32bafaab") : row.due;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([key, count]) => ({ key, label: key, count }));
}

/**
 * 聚合入口。`index` 由调用方构建（生产 = metadataCache 适配，证据 = 磁盘快照）；
 * 本函数只读索引，不触发写、不修改索引、不读时钟。
 */
export function todos(index: VaultIndex, options: TodoOptions = {}): TodoResult {
  const startedAt = Date.now();
  const groupBy: TodoGroupBy = options.groupBy ?? "priority";
  const limit = Number.isInteger(options.limit) && (options.limit as number) > 0 ? (options.limit as number) : 1000;
  const resolver = projectResolver(index);
  const rows: TodoRow[] = [];
  const codes: RowCode[] = [];

  for (const path of index.paths()) {
    const entry = index.get(path);
    if (entry === undefined || entry.bad || entry.frontmatter === null) {
      continue;
    }
    const frontmatter = entry.frontmatter;
    if (frontmatter.type !== "task") {
      continue;
    }
    const rawStatus = frontmatter.status;
    const status = typeof rawStatus === "string" ? rawStatus : "todo";
    if (CLOSED_STATUS.has(status)) {
      continue;
    }
    // 5 值状态机之外的 task 状态不静默丢行：按待办计入（F5 不改 F9 状态机，只做只读汇总）。
    const statusAllowed = (TASK_STATUS_VALUES as readonly string[]).includes(status);
    const rowCodes: ProjectRowCode[] = [];

    const rawPriority = frontmatter.priority;
    let priority = "P2";
    if (rawPriority !== undefined && rawPriority !== null) {
      priority = typeof rawPriority === "string" ? rawPriority : stringifyUnknown(rawPriority);
      if (typeof rawPriority !== "string" || priorityRankOf(priority) === INVALID_PRIORITY_RANK) {
        rowCodes.push("PRIORITY_INVALID");
        codes.push({ path, code: "PRIORITY_INVALID", field: "priority", raw: rawPriority });
      }
    }
    const priorityRank = priorityRankOf(priority);

    const rawDue = frontmatter.due;
    let due = "";
    let dueValid = true;
    if (rawDue !== undefined && rawDue !== null && rawDue !== "") {
      if (typeof rawDue === "string" && isStrictLocalDate(rawDue)) {
        due = rawDue;
      } else {
        due = typeof rawDue === "string" ? rawDue : "";
        dueValid = false;
        rowCodes.push("DUE_INVALID");
        codes.push({ path, code: "DUE_INVALID", field: "due", raw: rawDue });
      }
    }

    const link = parseProjectLink(frontmatter.project);
    let project: string | null = null;
    let unassigned = true;
    let group = "unassigned";
    if (link !== null) {
      const resolved = link.valid ? resolveProject(link.target, link.basename, resolver) : null;
      if (resolved === null) {
        rowCodes.push("ORPHAN_PROJECT");
        codes.push({ path, code: "ORPHAN_PROJECT", field: "project", raw: frontmatter.project });
      } else {
        project = basenameOf(resolved);
        group = project;
        unassigned = false;
      }
    }

    rows.push({
      path,
      priority,
      priorityRank,
      due,
      dueValid,
      project,
      projectRaw: typeof frontmatter.project === "string" ? frontmatter.project : null,
      group,
      unassigned,
      codes: rowCodes,
      invalid: rowCodes.length > 0 || !statusAllowed,
    });
  }

  rows.sort(compareRows);
  const returnedRows = rows.slice(0, limit);
  const groups = buildGroups(returnedRows, groupBy);
  const bucketSum = groups.reduce((sum, groupEntry) => sum + groupEntry.count, 0);
  const firstInvalid = returnedRows.findIndex((row) => row.invalid);
  const invalidLast =
    firstInvalid === -1 || returnedRows.slice(firstInvalid).every((row) => row.invalid);
  const invalidRows = rows
    .filter((row) => row.invalid)
    .map((row) => ({ path: row.path, codes: [...row.codes] }));
  const invalidCount = invalidRows.length;
  const unassignedRows = rows
    .filter((row) => row.unassigned)
    .map((row) => ({
      path: row.path,
      project: row.project,
      projectRaw: row.projectRaw,
      priority: row.priority,
      due: row.due,
      codes: [...row.codes],
    }));
  const unassignedCount = unassignedRows.length;
  const projectStats = projectCompletenessStats(index);

  return {
    total: rows.length,
    returned: returnedRows.length,
    limit,
    groupBy,
    groups,
    bucketSum,
    codes,
    rows: returnedRows,
    invalidCount,
    invalidRows,
    unassignedCount,
    unassignedRows,
    projectCount: resolver.count,
    dueAscViolations: dueAscViolationsOf(returnedRows),
    invalidLast,
    completeness: projectStats,
    ms: Date.now() - startedAt,
  };
}

/** A1 口径的项目字段齐全率（与项目反查表同一次遍历）。 */
function projectCompletenessStats(index: VaultIndex): { projects: number; complete: number; rate: number } {
  let projects = 0;
  let complete = 0;
  for (const path of index.paths()) {
    const entry = index.get(path);
    const frontmatter = entry?.frontmatter;
    if (entry === undefined || entry.bad || frontmatter === null || frontmatter === undefined || frontmatter.type !== "project") {
      continue;
    }
    projects += 1;
    if (projectCompleteness(frontmatter).present === PROJECT_REQUIRED_FIELD_COUNT) {
      complete += 1;
    }
  }
  return { projects, complete, rate: projects === 0 ? 0 : complete / projects };
}

/** 证据/单测用：一次聚合结果的稳定摘要（不含耗时，便于两次运行逐值相等）。 */
export function summarizeTodos(result: TodoResult): string {
  return JSON.stringify({
    total: result.total,
    returned: result.returned,
    groups: result.groups,
    bucketSum: result.bucketSum,
    codes: result.codes.map((code) => `${code.path}:${code.code}`),
    dueAscViolations: result.dueAscViolations,
    invalidLast: result.invalidLast,
    unassignedCount: result.unassignedCount,
  });
}
