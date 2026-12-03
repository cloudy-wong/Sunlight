/**
 * P-69 · 客户身份（F8/L4）：**路径是主键，别名只做显示与检索**。
 *
 * 卡面口径（深度附录「身份规则」+ 边界表第 1、2 行）：
 *  - 主键 = 库内相对路径（`normalizePath`）；`aliases` 仅用于检索与显示，**冲突时拒绝合并**；
 *  - 三张卡共用一个别名 → `E-CRM-AMBIGUOUS` 并列出冲突路径，不自动合并；
 *  - 客户文件被改名 → 以「路径变化 + aliases + 内容哈希」识别为同一实体，**提示确认**，不自动重建卡片；
 *  - 同名不同人（`张伟.md` / `张伟-2.md`）各自独立：列表出现两次，展示名带路径区分，
 *    任何写动作按路径落到单张卡（A1「点其中一个『已联系』不影响另一个」）。
 *
 * 纯函数、零 I/O、零 `obsidian` import：Node 单测与 Obsidian 渲染进程共用同一份实现。
 */
import { clientAliases } from "./client-schema";
import { basenameWithoutExtension, normalizeLinkPath, stripMarkdownExtension } from "./infer";

/** 边界表第 1 行的错误码（卡面逐字）。 */
export const IDENTITY_CONFLICT_CODE = "E-CRM-AMBIGUOUS" as const;
/** 主键来源（卡面：主键=库内相对路径，不是名字）。 */
export const IDENTITY_KEY_SOURCE = "vault-relative-path" as const;

/** 建索引的最小输入：路径 + 别名（+ 可选内容哈希，供改名识别）。 */
export interface IdentityRecord {
  readonly path: string;
  readonly aliases?: readonly string[];
  /** 内容哈希（任意稳定哈希，如 `fnv1a64(text)`）；改名识别用，缺失则只能按别名匹配。 */
  readonly contentHash?: string;
}

export interface ClientIdentity {
  /** 主键 = 归一化后的库内相对路径（含 `.md`）。 */
  readonly id: string;
  readonly path: string;
  /** 文件名（不含扩展名），只用于显示。 */
  readonly title: string;
  readonly aliases: string[];
  /** 展示名：默认 `title`；身份冲突时带路径（A1「列表出现两次（带文件路径区分）」）。 */
  readonly display: string;
  /** 该身份的名字/别名是否与其他身份冲突。 */
  readonly ambiguous: boolean;
}

export type IdentityConflictKind = "alias" | "title";

export interface IdentityConflict {
  readonly code: typeof IDENTITY_CONFLICT_CODE;
  /** 冲突的名字（别名或文件名）。 */
  readonly name: string;
  readonly kind: IdentityConflictKind;
  /** 冲突的全部路径（升序，可直接进证据）。 */
  readonly paths: string[];
  /** 永不自动合并（卡面边界表第 1 行）。 */
  readonly auto_merge: false;
  readonly message: string;
}

export interface IdentityIndex {
  /** 主键 → 身份（`path` 与去 `.md` 两种写法都能查到同一身份）。 */
  readonly byId: Map<string, ClientIdentity>;
  readonly byPath: Map<string, ClientIdentity>;
  /** 文件名 → 路径列表（>1 即同名不同人）。 */
  readonly byTitle: Map<string, string[]>;
  /** 别名 → 路径列表（>1 即共用别名）。 */
  readonly byAlias: Map<string, string[]>;
  readonly conflicts: IdentityConflict[];
  /** 冲突涉及的路径集合（展示名要带路径）。 */
  readonly ambiguousPaths: Set<string>;
}

/** 主键：库内相对路径归一（不做大小写折叠——Obsidian 路径大小写敏感）。 */
export function identityKey(path: string): string {
  return normalizeLinkPath(path);
}

/** 单条记录 → 身份（`ambiguous`/`display` 由 `buildIdentityIndex` 回填）。 */
export function identityOf(record: IdentityRecord): ClientIdentity {
  const path = identityKey(record.path);
  return {
    id: path,
    path,
    title: basenameWithoutExtension(path),
    aliases: [...(record.aliases ?? [])],
    display: basenameWithoutExtension(path),
    ambiguous: false,
  };
}

function pushInto(map: Map<string, string[]>, key: string, path: string): void {
  if (key === "") {
    return;
  }
  const bucket = map.get(key);
  if (bucket === undefined) {
    map.set(key, [path]);
    return;
  }
  if (!bucket.includes(path)) {
    bucket.push(path);
  }
}

/** 把 `["a", "a", "b"]` 之类的记录规整成按路径升序、无重复的列表（证据可复现）。 */
function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * 建身份索引：路径主键 + 名字/别名反查 + 冲突清单。
 * 冲突只记录、**不合并**；`byId` 永远按路径一项一项，同名不会折叠（失败模式①：名字做主键）。
 */
export function buildIdentityIndex(records: readonly IdentityRecord[]): IdentityIndex {
  const byId = new Map<string, ClientIdentity>();
  const byPath = new Map<string, ClientIdentity>();
  const byTitle = new Map<string, string[]>();
  const byAlias = new Map<string, string[]>();

  for (const record of records) {
    const identity = identityOf(record);
    if (identity.id === "") {
      continue;
    }
    byId.set(identity.id, identity);
    byId.set(stripMarkdownExtension(identity.id), identity);
    byPath.set(identity.id, identity);
    pushInto(byTitle, identity.title, identity.id);
    for (const alias of clientAliases({ aliases: identity.aliases })) {
      pushInto(byAlias, alias, identity.id);
    }
  }

  const conflicts: IdentityConflict[] = [];
  const ambiguousPaths = new Set<string>();

  for (const [name, paths] of byAlias) {
    if (paths.length > 1) {
      const sorted = sortedUnique(paths);
      conflicts.push({
        code: IDENTITY_CONFLICT_CODE,
        name,
        kind: "alias",
        paths: sorted,
        auto_merge: false,
        message: `别名「${name}」被 ${sorted.length} 张客户卡共用：拒绝自动合并，请改别名或显式指定路径`,
      });
      for (const path of sorted) {
        ambiguousPaths.add(path);
      }
    }
  }
  for (const [name, paths] of byTitle) {
    if (paths.length > 1) {
      const sorted = sortedUnique(paths);
      conflicts.push({
        code: IDENTITY_CONFLICT_CODE,
        name,
        kind: "title",
        paths: sorted,
        auto_merge: false,
        message: `文件名「${name}」被 ${sorted.length} 张客户卡共用：按路径区分，不按名字合并`,
      });
      for (const path of sorted) {
        ambiguousPaths.add(path);
      }
    }
  }
  conflicts.sort((left, right) =>
    left.name === right.name ? (left.kind < right.kind ? -1 : 1) : left.name < right.name ? -1 : 1,
  );

  // 回填展示名：冲突路径带「 · 路径」，其余保持文件名（P-68 列表口径不变）。
  for (const [path, identity] of byPath) {
    if (ambiguousPaths.has(path)) {
      byPath.set(path, { ...identity, display: `${identity.title} · ${path}`, ambiguous: true });
    }
  }
  for (const [key, identity] of byId) {
    byId.set(key, byPath.get(identity.path) ?? identity);
  }

  return { byId, byPath, byTitle, byAlias, conflicts, ambiguousPaths };
}

export interface IdentityResolution {
  /** 命中的主键；歧义/未命中为 null。 */
  readonly id: string | null;
  readonly path: string | null;
  readonly ambiguous: boolean;
  readonly candidates: string[];
  readonly code: typeof IDENTITY_CONFLICT_CODE | null;
  readonly message: string;
}

/**
 * 解析一个名字/路径到身份：
 *  - 先按**路径**精确匹配（主键优先，`[[bench/crm/clients/张伟-2]]` 一定能定位）；
 *  - 再按文件名/别名，**唯一才返回**；多处命中 → `E-CRM-AMBIGUOUS` + 候选路径，不猜。
 */
export function resolveIdentity(index: IdentityIndex, raw: string): IdentityResolution {
  const key = identityKey(raw);
  const direct = index.byPath.get(key) ?? index.byPath.get(`${stripMarkdownExtension(key)}.md`);
  if (direct !== undefined) {
    return {
      id: direct.id,
      path: direct.path,
      ambiguous: false,
      candidates: [direct.path],
      code: null,
      message: "按路径命中（路径是主键）",
    };
  }
  const name = basenameWithoutExtension(key);
  const candidates = sortedUnique([...(index.byTitle.get(name) ?? []), ...(index.byAlias.get(name) ?? [])]);
  if (candidates.length === 1) {
    return {
      id: candidates[0] ?? null,
      path: candidates[0] ?? null,
      ambiguous: false,
      candidates,
      code: null,
      message: "按名字/别名唯一命中",
    };
  }
  if (candidates.length === 0) {
    return { id: null, path: null, ambiguous: false, candidates: [], code: null, message: "未命中任何客户" };
  }
  return {
    id: null,
    path: null,
    ambiguous: true,
    candidates,
    code: IDENTITY_CONFLICT_CODE,
    message: `「${name}」命中 ${candidates.length} 张卡：${candidates.join(" / ")}（不自动合并）`,
  };
}

export interface IdentityMatch {
  readonly id: string;
  readonly path: string;
  readonly display: string;
  readonly via: "path" | "title" | "alias";
}

/**
 * 检索：路径 / 文件名 / 别名任一包含查询串即命中（大小写不敏感）。
 * 悬空/缺失链接的客户照样能被检索到（A5「检索时该客户仍可命中」）——本函数不读链接状态。
 */
export function searchIdentities(index: IdentityIndex, query: string): IdentityMatch[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return [];
  }
  const matches: IdentityMatch[] = [];
  const seen = new Set<string>();
  for (const identity of index.byPath.values()) {
    const via: IdentityMatch["via"] | null = identity.path.toLowerCase().includes(needle)
      ? "path"
      : identity.title.toLowerCase().includes(needle)
        ? "title"
        : identity.aliases.some((alias) => alias.toLowerCase().includes(needle))
          ? "alias"
          : null;
    if (via === null || seen.has(identity.id)) {
      continue;
    }
    seen.add(identity.id);
    matches.push({ id: identity.id, path: identity.path, display: identity.display, via });
  }
  matches.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return matches;
}

/* ------------------------------- 改名识别 ---------------------- */

export type RenameMatchBy = "alias" | "content_hash";

export interface RenameCandidate {
  readonly from: string;
  readonly to: string;
  readonly by: RenameMatchBy;
  readonly same_entity: true;
  /** 卡面：提示确认；本函数从不自动应用。 */
  readonly confirm_required: true;
  readonly auto_applied: false;
  readonly message: string;
}

/**
 * 边界表第 2 行：文件被改名后，用「旧路径消失 + 新路径出现」配对同一实体。
 * 判据（按优先级）：共享别名（非空且唯一）→ 内容哈希相同。
 * 只产出候选，调用方必须提示确认；不重建卡片、不改 `last_contact`。
 */
export function detectRenames(
  previous: readonly IdentityRecord[],
  current: readonly IdentityRecord[],
): RenameCandidate[] {
  const currentPaths = new Set(current.map((record) => identityKey(record.path)));
  const previousPaths = new Set(previous.map((record) => identityKey(record.path)));
  const vanished = previous.filter((record) => !currentPaths.has(identityKey(record.path)));
  const appeared = current.filter((record) => !previousPaths.has(identityKey(record.path)));

  const candidates: RenameCandidate[] = [];
  const usedAppeared = new Set<string>();

  for (const oldRecord of vanished) {
    const oldAliases = sortedUnique(clientAliases({ aliases: [...(oldRecord.aliases ?? [])] }));
    let match: { record: IdentityRecord; by: RenameMatchBy } | null = null;
    if (oldAliases.length > 0) {
      for (const newRecord of appeared) {
        if (usedAppeared.has(identityKey(newRecord.path))) {
          continue;
        }
        const newAliases = new Set(clientAliases({ aliases: [...(newRecord.aliases ?? [])] }));
        const shared = oldAliases.filter((alias) => newAliases.has(alias));
        if (shared.length > 0) {
          match = { record: newRecord, by: "alias" };
          break;
        }
      }
    }
    if (match === null && oldRecord.contentHash !== undefined && oldRecord.contentHash !== "") {
      for (const newRecord of appeared) {
        if (usedAppeared.has(identityKey(newRecord.path))) {
          continue;
        }
        if (newRecord.contentHash === oldRecord.contentHash) {
          match = { record: newRecord, by: "content_hash" };
          break;
        }
      }
    }
    if (match === null) {
      continue;
    }
    usedAppeared.add(identityKey(match.record.path));
    candidates.push({
      from: identityKey(oldRecord.path),
      to: identityKey(match.record.path),
      by: match.by,
      same_entity: true,
      confirm_required: true,
      auto_applied: false,
      message:
        match.by === "alias"
          ? "路径变化但共享别名：识别为同一实体，等待确认（不自动改卡片）"
          : "路径变化但内容哈希相同：识别为同一实体，等待确认（不自动改卡片）",
    });
  }
  candidates.sort((left, right) => (left.from < right.from ? -1 : left.from > right.from ? 1 : 0));
  return candidates;
}

/** 证据用：索引摘要（冲突数 / 同名组 / 别名组 / 客户数）。 */
export interface IdentitySummary {
  readonly clients: number;
  readonly path_keys: number;
  readonly duplicate_titles: Array<{ title: string; paths: string[] }>;
  readonly shared_aliases: Array<{ alias: string; paths: string[] }>;
  readonly conflicts: IdentityConflict[];
  readonly ambiguous_paths: string[];
  readonly auto_merge: false;
  readonly key_source: typeof IDENTITY_KEY_SOURCE;
}

export function identitySummary(index: IdentityIndex): IdentitySummary {
  const duplicateTitles: Array<{ title: string; paths: string[] }> = [];
  const sharedAliases: Array<{ alias: string; paths: string[] }> = [];
  for (const [title, paths] of index.byTitle) {
    if (paths.length > 1) {
      duplicateTitles.push({ title, paths: sortedUnique(paths) });
    }
  }
  for (const [alias, paths] of index.byAlias) {
    if (paths.length > 1) {
      sharedAliases.push({ alias, paths: sortedUnique(paths) });
    }
  }
  duplicateTitles.sort((left, right) => (left.title < right.title ? -1 : 1));
  sharedAliases.sort((left, right) => (left.alias < right.alias ? -1 : 1));
  return {
    clients: index.byPath.size,
    path_keys: index.byId.size,
    duplicate_titles: duplicateTitles,
    shared_aliases: sharedAliases,
    conflicts: index.conflicts,
    ambiguous_paths: sortedUnique([...index.ambiguousPaths]),
    auto_merge: false,
    key_source: IDENTITY_KEY_SOURCE,
  };
}

/** 展示名同步（视图/证据共用）：索引里回填过的 `display` 直接给列表用。 */
export function displayNameOf(index: IdentityIndex, path: string): string {
  const identity = index.byPath.get(identityKey(path));
  return identity === undefined ? basenameWithoutExtension(path) : identity.display;
}
