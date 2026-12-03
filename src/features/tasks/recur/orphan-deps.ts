/**
 * P-27 · 孤儿依赖（`orphan-deps.ts`）。
 *
 * 口径（卡面动作 5 + 失败模式③ + C-01 `N-05`）：
 *  - `depends_on` 解析不到目标时，**保留原链接**、行标 `DEP-MISSING`、`orphans` 里带该引用；
 *    绝不静默删除链接、绝不改写 frontmatter（复用 P-24 的 `buildDag` 孤儿判定，不重写解析逻辑）。
 *  - 只读库：先 dry-run 探测可写；不可写直接返回 `READONLY-VAULT`（`written` 恒 0）。
 *    「标记」是纯内存动作，本来就不写库；只读判断只决定入口是否继续，避免上层误以为可以修复。
 */
import type { FileRefLike, MutationHost, MutationVault } from "../../../core/mutation/process";
import { buildDag, normalizeDependencyRef, type TaskRow } from "../deps/graph";

export const DEP_MISSING = "DEP-MISSING" as const;
export type DepMissingBadge = typeof DEP_MISSING;

export interface OrphanRow {
  path: string;
  /** 原值逐字保留（只读拷贝，不回写）。 */
  depends_on: string[];
  /** 解析不到的引用（裸引用；与 `buildDag().orphans` 同口径）。 */
  missing: string[];
  /** UI 行标。 */
  badge: DepMissingBadge;
}

export interface OrphanScan {
  ok: true;
  /** 全库解析不到的引用，按首次出现去重（= `buildDag().orphans`）。 */
  orphans: string[];
  /** 只包含有缺失依赖的行；`orphans.length` 与 `missing` 总数一致（每行可多条）。 */
  rows: OrphanRow[];
  /** 永远 0：本模块不写库。 */
  written: 0;
  /** 原链接是否逐字保留（A4）。 */
  preserved: true;
  /** 写库动作清单（恒为空数组，供证据打印）。 */
  edits: [];
}

export interface OrphanApplyResult {
  ok: boolean;
  code?: "READONLY-VAULT";
  scan: OrphanScan;
  written: 0;
}

export interface OrphanHost extends MutationHost {
  vault: MutationVault;
  probeWritable?: (path: string) => Promise<boolean>;
}

function fileRef(host: OrphanHost, path: string): FileRefLike {
  try {
    return host.vault.getAbstractFileByPath?.(path) ?? { path };
  } catch {
    return { path };
  }
}

async function canWrite(host: OrphanHost, path: string): Promise<boolean> {
  if (host.probeWritable !== undefined) {
    try {
      return await host.probeWritable(path);
    } catch {
      return false;
    }
  }
  try {
    await host.vault.process(fileRef(host, path), (data) => data);
    return true;
  } catch {
    return false;
  }
}

/**
 * 纯内存扫描：建一次 DAG → 把 `dag.orphans` 映射回每一行。
 * 不抛异常（坏 path / 空 depends_on / 非字符串项都跳过）；不改入参。
 */
export function scanOrphanDeps(rows: readonly TaskRow[]): OrphanScan {
  const dag = buildDag(rows);
  const orphanSet = new Set(dag.orphans);
  const result: OrphanRow[] = [];
  for (const row of rows) {
    const dependsOn = Array.isArray(row.depends_on) ? row.depends_on : [];
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const raw of dependsOn) {
      if (typeof raw !== "string") {
        continue;
      }
      const ref = normalizeDependencyRef(raw);
      if (ref.length === 0 || !orphanSet.has(ref) || seen.has(ref)) {
        continue;
      }
      seen.add(ref);
      missing.push(ref);
    }
    if (missing.length > 0) {
      result.push({
        path: row.path,
        depends_on: dependsOn.map((item) => String(item)),
        missing,
        badge: DEP_MISSING,
      });
    }
  }
  return {
    ok: true,
    orphans: [...dag.orphans],
    rows: result,
    written: 0,
    preserved: true,
    edits: [],
  };
}

/** `path → missing refs` 索引（表格视图行标用）。 */
export function orphanIndex(rows: readonly TaskRow[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const row of scanOrphanDeps(rows).rows) {
    index.set(row.path, row.missing);
  }
  return index;
}

/**
 * 带只读闸门的入口：只读库返回 `READONLY-VAULT`，可写库返回扫描结果但**仍然不写**。
 * 这样 UI 可以统一走一个入口，而 A4 的「保留原值 + 标记不删」在任何分支都成立。
 */
export async function applyOrphanDeps(
  host: OrphanHost | null,
  rows: readonly TaskRow[],
): Promise<OrphanApplyResult> {
  const scan = scanOrphanDeps(rows);
  if (host === null || rows.length === 0) {
    return { ok: true, scan, written: 0 };
  }
  const first = rows.find((row) => typeof row.path === "string" && row.path.length > 0);
  if (first === undefined) {
    return { ok: true, scan, written: 0 };
  }
  if (!(await canWrite(host, first.path))) {
    return { ok: false, code: "READONLY-VAULT", scan, written: 0 };
  }
  return { ok: true, scan, written: 0 };
}
