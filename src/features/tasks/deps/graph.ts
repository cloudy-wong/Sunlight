/**
 * P-24 · C-07 §3 · 依赖图建图（纯函数、零 I/O、零 `obsidian` import）。
 *
 * 设计口径（卡面动作 2 / 深度附录「接口契约」）：
 *  - 节点键 = **笔记路径**（不是标题）；
 *  - 边的方向 = 前置 → 后继（`from` 是前置，`to` 是依赖它的任务），这样拓扑序天然是「前置先出」，
 *    顺延一次扫完即可；
 *  - 边去重键 = `from + '\u0000' + to`（自环也保留一条，交给 `topoOrder` 报 `DEPS-CYCLE`）；
 *  - `depends_on` 里的 `[[ ]]`、`|别名`、`#标题` 统一剥掉后再解析成路径；
 *  - 解析不到的引用进 `orphans`（A8 删前置成孤儿），不抛异常、不改写任何 frontmatter。
 */

export interface TaskRow {
  /** 笔记路径（仓库相对路径，节点键）。 */
  path: string;
  /** 标题（可选，仅用于把 `[[标题]]` 解析成路径）。 */
  title?: string;
  /** C-01 §2 status 五值；缺失按 `todo`（未完成、不解锁）。 */
  status?: string;
  /** 本地日历日 `YYYY-MM-DD`；空串/非法值时顺延跳过该前置的日期约束。 */
  start?: string;
  due?: string;
  depends_on?: readonly string[];
  estimate_min?: number;
}

export interface DagEdge {
  /** 前置任务的路径。 */
  from: string;
  /** 依赖它的任务路径。 */
  to: string;
}

export interface Dag {
  /** 节点（笔记路径），按入参行序去重。 */
  nodes: string[];
  /** 边（前置 → 后继），按 `from + '\0' + to` 去重。 */
  edges: DagEdge[];
  /** `depends_on` 指向不存在笔记的引用（剥括号后的原文），按首次出现去重。 */
  orphans: string[];
  /** 路径 → 原始行（只读使用，绝不回写）。 */
  tasks: Map<string, TaskRow>;
  /** 路径 → 直接前置路径。 */
  prereqs: Map<string, string[]>;
  /** 路径 → 直接后继路径。 */
  dependents: Map<string, string[]>;
}

/** 剥掉 `[[...]]`、`![[...]]`、`|别名`、`#标题片段`，返回裸引用。 */
export function normalizeDependencyRef(raw: string): string {
  let text = String(raw ?? "").trim();
  text = text.replace(/^!?\[\[/, "").replace(/\]\]$/, "");
  const pipe = text.indexOf("|");
  if (pipe >= 0) {
    text = text.slice(0, pipe);
  }
  const heading = text.indexOf("#");
  if (heading >= 0) {
    text = text.slice(0, heading);
  }
  return text.trim();
}

function stripMdExtension(value: string): string {
  return value.replace(/\.md$/i, "");
}

function basenameOf(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

/**
 * 建图 `O(V+E)`。
 *
 * `edges` 的顺序由 `rows` 行序与 `depends_on` 数组序决定（确定性，便于哈希比较）；
 * 重复路径只保留首行（`nodes` 去重），不修改 `rows` 内任何字段。
 */
export function buildDag(rows: readonly TaskRow[]): Dag {
  const nodes: string[] = [];
  const tasks = new Map<string, TaskRow>();
  const byPath = new Map<string, string>();
  const byAlias = new Map<string, string>();

  for (const row of rows) {
    const path = row.path;
    if (typeof path !== "string" || path.length === 0 || tasks.has(path)) {
      continue;
    }
    nodes.push(path);
    tasks.set(path, row);
    byPath.set(path, path);
    byPath.set(stripMdExtension(path), path);
    const aliasKeys = [basenameOf(path), stripMdExtension(basenameOf(path))];
    if (typeof row.title === "string" && row.title.length > 0) {
      aliasKeys.push(row.title);
    }
    for (const key of aliasKeys) {
      if (!byAlias.has(key)) {
        byAlias.set(key, path);
      }
    }
  }

  const edges: DagEdge[] = [];
  const edgeKeys = new Set<string>();
  const orphanSet = new Set<string>();
  const orphans: string[] = [];
  const prereqs = new Map<string, string[]>();
  const dependents = new Map<string, string[]>();
  for (const path of nodes) {
    prereqs.set(path, []);
    dependents.set(path, []);
  }

  for (const row of rows) {
    const to = row.path;
    if (!tasks.has(to) || tasks.get(to) !== row) {
      continue;
    }
    for (const raw of row.depends_on ?? []) {
      if (typeof raw !== "string") {
        continue;
      }
      const ref = normalizeDependencyRef(raw);
      if (ref.length === 0) {
        continue;
      }
      const from = byPath.get(ref) ?? byAlias.get(ref);
      if (from === undefined) {
        if (!orphanSet.has(ref)) {
          orphanSet.add(ref);
          orphans.push(ref);
        }
        continue;
      }
      const key = `${from}\u0000${to}`;
      if (edgeKeys.has(key)) {
        continue;
      }
      edgeKeys.add(key);
      edges.push({ from, to });
      const fromPrereqs = prereqs.get(to);
      if (fromPrereqs !== undefined) {
        fromPrereqs.push(from);
      }
      const fromDependents = dependents.get(from);
      if (fromDependents !== undefined) {
        fromDependents.push(to);
      }
    }
  }

  return { nodes, edges, orphans, tasks, prereqs, dependents };
}
