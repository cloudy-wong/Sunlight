/**
 * P-33 · v1 项目笔记 → v2 迁移（C-01 §5 的 F5 项目侧映射；不碰任务模型）。
 *
 * 映射（卡面动作 5 逐条）：
 * - `status: doing` → `active`（其余 v2 四值原样保留）；
 * - `owner` 缺失 → 补空串 `owner: ""`；
 * - `priority` 缺失 → 补 `P2`；
 * - `template_version: 2`、`schemaVersion: 2`（已存在则原位改值，不追加重复键）；
 * - `due` 缺失**保持缺失**（不写 `1970-01-01`，也不补空串）；
 * - 未知字段（不在 v2 项目 7 键 + `template_version` 里的键）逐字保留：只改已知键的 value 行，其余行原样拼回。
 *
 * 幂等：先判 `schemaVersion === 2 && template_version === 2` 短路，二次运行 `changed=0` 且文件一个字节不动。
 *
 * 本文件不 import obsidian、不 import node:crypto：Node 单测（内存/磁盘宿主）、CLI 迁移与 Obsidian
 * 渲染进程跑同一份实现；sha256 由调用方（CLI）用 node:crypto 计算。
 */

/** v2 项目 frontmatter 的已知键（含迁移引入的 `template_version`）；其余键都算未知字段。 */
export const PROJECT_MIGRATE_KNOWN_KEYS = [
  "type",
  "status",
  "priority",
  "due",
  "area",
  "owner",
  "schemaVersion",
  "template_version",
] as const;

export const PROJECT_TEMPLATE_VERSION = 2 as const;
export const PROJECT_SCHEMA_VERSION_V2 = 2 as const;

export const PROJECT_MIGRATE_CODES = [
  "MIGRATED",
  "ALREADY_V2",
  "NOT_PROJECT",
  "NO_FRONTMATTER",
  "FUTURE_VERSION",
  "NO_CHANGE",
] as const;
export type ProjectMigrateCode = (typeof PROJECT_MIGRATE_CODES)[number];

export interface ProjectFrontmatterSnapshot {
  type: string | null;
  status: string | null;
  priority: string | null;
  owner: string | null;
  due: string | null;
  schemaVersion: number | null;
  templateVersion: number | null;
}

export interface ProjectTextMigration {
  /** 迁移后的全文（未变更时与输入逐字节相等）。 */
  text: string;
  changed: boolean;
  codes: ProjectMigrateCode[];
  before: ProjectFrontmatterSnapshot;
  after: ProjectFrontmatterSnapshot;
  /** 迁移前/后 `due` 键是否缺失（A5 的「3 篇仍缺 due」）。 */
  dueMissingBefore: boolean;
  dueMissingAfter: boolean;
  /** 未知字段的原文行（含续行），用于「12/12 逐字保留」对拍。 */
  unknownBefore: string[];
  unknownAfter: string[];
  unknownPreserved: boolean;
  bytesBefore: number;
  bytesAfter: number;
}

export interface ProjectMigrationResult extends ProjectTextMigration {
  path: string;
}

export interface MigrateHost {
  read(path: string): string | Promise<string>;
  write(path: string, text: string): void | Promise<void>;
}

interface ParsedBlock {
  lines: string[];
  /** 每行归属的顶层键（续行归上一个键；空行/注释为 null）。 */
  owners: Array<string | null>;
  closeIndex: number;
}

const FRONTMATTER_KEY_RE = /^([A-Za-z0-9_-]+):(?:\s|$)/;

const EMPTY_SNAPSHOT: ProjectFrontmatterSnapshot = {
  type: null,
  status: null,
  priority: null,
  owner: null,
  due: null,
  schemaVersion: null,
  templateVersion: null,
};

function splitLines(text: string): { lines: string[]; eol: string } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const normalized = text.replace(/\r\n/g, "\n");
  const finalEol = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (finalEol) {
    lines.pop();
  }
  return { lines, eol };
}

function parseBlock(text: string): ParsedBlock | null {
  const { lines } = splitLines(text);
  if ((lines[0] ?? "") !== "---") {
    return null;
  }
  const closeIndex = lines.indexOf("---", 1);
  if (closeIndex === -1) {
    return null;
  }
  const blockLines = lines.slice(1, closeIndex);
  const owners: Array<string | null> = [];
  let current: string | null = null;
  for (const line of blockLines) {
    const match = FRONTMATTER_KEY_RE.exec(line);
    if (match !== null) {
      current = match[1] ?? null;
      owners.push(current);
      continue;
    }
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) {
      owners.push(null);
      continue;
    }
    // 续行（缩进/list/多行标量）归上一个键；没有上一个键的行不能安全迁移。
    owners.push(current);
  }
  return { lines: blockLines, owners, closeIndex };
}

function scalarOf(raw: string): string | null {
  const value = raw.trim();
  if (value === "") {
    return null;
  }
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function keyOf(line: string): { key: string; raw: string } | null {
  const match = FRONTMATTER_KEY_RE.exec(line);
  if (match === null) {
    return null;
  }
  return { key: match[1] ?? "", raw: line.slice(line.indexOf(":") + 1) };
}

function numberOrNull(value: string | null): number | null {
  if (value === null || !/^-?\d+$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function snapshotOf(block: ParsedBlock): ProjectFrontmatterSnapshot {
  const values = new Map<string, string | null>();
  for (let index = 0; index < block.lines.length; index += 1) {
    if (block.owners[index] === null || block.owners[index] === undefined) {
      continue;
    }
    const parsed = keyOf(block.lines[index] ?? "");
    if (parsed !== null) {
      values.set(parsed.key, scalarOf(parsed.raw));
    }
  }
  return {
    type: values.get("type") ?? null,
    status: values.get("status") ?? null,
    priority: values.get("priority") ?? null,
    owner: values.get("owner") ?? null,
    due: values.get("due") ?? null,
    schemaVersion: numberOrNull(values.get("schemaVersion") ?? null),
    templateVersion: numberOrNull(values.get("template_version") ?? null),
  };
}

/** 读一份项目 frontmatter 的关键值（缺失 = null；无 frontmatter = null）。 */
export function readProjectSnapshot(text: string): ProjectFrontmatterSnapshot | null {
  const block = parseBlock(text);
  return block === null ? null : snapshotOf(block);
}

/** 未知字段原文（键 + 其全部续行），按文件内顺序返回；用来证明「逐字保留」。 */
export function unknownFieldLines(text: string): string[] {
  const block = parseBlock(text);
  if (block === null) {
    return [];
  }
  const known: ReadonlySet<string> = new Set(PROJECT_MIGRATE_KNOWN_KEYS);
  const out: string[] = [];
  let keep = false;
  for (let index = 0; index < block.lines.length; index += 1) {
    const owner = block.owners[index];
    if (owner !== null && owner !== undefined) {
      keep = !known.has(owner);
    }
    if (keep) {
      out.push(block.lines[index] ?? "");
    }
  }
  return out;
}

function replaceValue(line: string, value: string): string {
  const colon = line.indexOf(":");
  return `${line.slice(0, colon + 1)} ${value}`;
}

function rebuild(text: string, block: ParsedBlock, outLines: string[]): string {
  const { lines, eol } = splitLines(text);
  const combined = [...lines.slice(0, 1), ...outLines, ...lines.slice(block.closeIndex)];
  return combined.join(eol);
}

/**
 * 纯文本迁移入口：返回新文本 + 逐文件结果（不写盘）。
 * 二次调用：`schemaVersion: 2 && template_version: 2` 直接短路，返回同一份文本且 `changed=false`。
 */
export function migrateProjectText(text: string): ProjectTextMigration {
  const block = parseBlock(text);
  if (block === null) {
    return {
      text,
      changed: false,
      codes: ["NO_FRONTMATTER"],
      before: { ...EMPTY_SNAPSHOT },
      after: { ...EMPTY_SNAPSHOT },
      dueMissingBefore: true,
      dueMissingAfter: true,
      unknownBefore: [],
      unknownAfter: [],
      unknownPreserved: true,
      bytesBefore: text.length,
      bytesAfter: text.length,
    };
  }
  const before = snapshotOf(block);
  const unknownBefore = unknownFieldLines(text);
  const unchanged = (codes: ProjectMigrateCode[]): ProjectTextMigration => ({
    text,
    changed: false,
    codes,
    before,
    after: before,
    dueMissingBefore: before.due === null,
    dueMissingAfter: before.due === null,
    unknownBefore,
    unknownAfter: unknownBefore,
    unknownPreserved: true,
    bytesBefore: text.length,
    bytesAfter: text.length,
  });

  if (before.type !== "project") {
    return unchanged(["NOT_PROJECT"]);
  }
  if (before.schemaVersion !== null && before.schemaVersion > PROJECT_SCHEMA_VERSION_V2) {
    // C-01 §5.3 / N-01：未来版本只读，不回退、不拆字段。
    return unchanged(["FUTURE_VERSION"]);
  }
  if (before.schemaVersion === PROJECT_SCHEMA_VERSION_V2 && before.templateVersion === PROJECT_TEMPLATE_VERSION) {
    return unchanged(["ALREADY_V2"]);
  }

  const seen = new Set<string>();
  let changed = false;
  const outLines = block.lines.map((line) => {
    const parsed = keyOf(line);
    if (parsed === null) {
      return line;
    }
    seen.add(parsed.key);
    const raw = scalarOf(parsed.raw);
    if (parsed.key === "status" && raw === "doing") {
      changed = true;
      return replaceValue(line, "active");
    }
    if (parsed.key === "schemaVersion" && raw !== String(PROJECT_SCHEMA_VERSION_V2)) {
      changed = true;
      return replaceValue(line, String(PROJECT_SCHEMA_VERSION_V2));
    }
    if (parsed.key === "template_version" && raw !== String(PROJECT_TEMPLATE_VERSION)) {
      changed = true;
      return replaceValue(line, String(PROJECT_TEMPLATE_VERSION));
    }
    return line;
  });
  if (!seen.has("owner")) {
    outLines.push('owner: ""');
    changed = true;
  }
  if (!seen.has("priority")) {
    outLines.push("priority: P2");
    changed = true;
  }
  if (!seen.has("schemaVersion")) {
    outLines.push(`schemaVersion: ${PROJECT_SCHEMA_VERSION_V2}`);
    changed = true;
  }
  if (!seen.has("template_version")) {
    outLines.push(`template_version: ${PROJECT_TEMPLATE_VERSION}`);
    changed = true;
  }
  // due 缺失：不追加任何行（不写 1970-01-01、不补空串）。
  if (!changed) {
    return unchanged(["NO_CHANGE"]);
  }
  const migrated = rebuild(text, block, outLines);
  const after = readProjectSnapshot(migrated) as ProjectFrontmatterSnapshot;
  const unknownAfter = unknownFieldLines(migrated);
  return {
    text: migrated,
    changed: true,
    codes: ["MIGRATED"],
    before,
    after,
    dueMissingBefore: before.due === null,
    dueMissingAfter: after.due === null,
    unknownBefore,
    unknownAfter,
    unknownPreserved: JSON.stringify(unknownBefore) === JSON.stringify(unknownAfter),
    bytesBefore: text.length,
    bytesAfter: migrated.length,
  };
}

/** 迁移器：读文本 → 纯迁移 → 只有 `changed` 才写回（二次运行零写入）。 */
export class ProjectMigrator {
  private readonly host: MigrateHost;

  constructor(host: MigrateHost) {
    this.host = host;
  }

  async migrateProject(path: string): Promise<ProjectMigrationResult> {
    const text = await this.host.read(path);
    const result = migrateProjectText(text);
    if (result.changed) {
      await this.host.write(path, result.text);
    }
    return { path, ...result };
  }

  /** 卡面接口契约：`migrateProjects(paths) -> {changed, codes}`。 */
  async migrateProjects(paths: string[]): Promise<{
    changed: number;
    codes: ProjectMigrateCode[];
    results: ProjectMigrationResult[];
  }> {
    const results: ProjectMigrationResult[] = [];
    for (const path of paths) {
      results.push(await this.migrateProject(path));
    }
    const codes: ProjectMigrateCode[] = [];
    for (const result of results) {
      codes.push(...result.codes);
    }
    return { changed: results.filter((result) => result.changed).length, codes, results };
  }
}
