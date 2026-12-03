/**
 * P-12 · C-01 §5 · v1→v2 frontmatter 迁移（读→改→读回的内核部分）。
 *
 * 迁移口径（卡面「算法」）：
 *  - **原对象改键**，不按 schema 重建 → 未知字段天然保留（D8-01）；
 *  - `migrateV1ToV2(fm)` 纯函数：键改名、`depends`/字符串 `depends_on` 归一为数组、补 `schemaVersion: 2`；
 *  - 幂等：第二次输入已是 v2，键名已是新名、`asArray` 幂等 → 输出逐字节相同；
 *  - 校验与写盘分离：`planTaskWrite(fm)` 先迁移再校验，非 ok 不产生可写计划（调用方不得写盘）；
 *  - 未来版本（`schemaVersion > 2`）拒绝迁移并原样报 `{ok:false,reason:"future-version"}`。
 *
 * 不 import obsidian 运行时：Node 单测 / 真磁盘 harness / Obsidian 渲染进程注入跑同一份代码。
 */
import {
  TASK_SCHEMA_VERSION,
  isPlainRecord,
  validateTaskFrontmatter,
  type TaskStatus,
  type TaskValidationError,
} from "./schema";

/** C-01 §5.1：v1 键名 → v2 键名（只在迁移层出现，不自造第三套键名）。 */
export const V1_KEY_RENAMES: Readonly<Record<string, string>> = {
  sv: "schemaVersion",
  depends: "depends_on",
  estimate: "estimate_min",
  repeat_rule: "repeat",
};

/** C-01 §5.1：v1 状态词 → v2 枚举。 */
export const V1_STATUS_MAP: Readonly<Record<string, TaskStatus>> = {
  open: "todo",
  closed: "done",
};

export type TaskMigrationFailure = { ok: false; reason: "future-version" | "invalid-input" };

export type TaskMigrationResult =
  | { ok: true; frontmatter: Record<string, unknown>; changedKeys: string[] }
  | TaskMigrationFailure;

export type TaskWritePlan =
  | { ok: true; frontmatter: Record<string, unknown>; changedKeys: string[]; validation: { ok: true } }
  | TaskMigrationFailure
  | { ok: false; reason: "invalid-frontmatter"; errors: TaskValidationError[] };

/**
 * `depends_on` 归一：
 *  - `string[]` → 原样（浅拷贝）幂等；
 *  - v1 `depends`（C-01 §5.1：逗号分隔字符串）→ 按逗号切成数组；
 *  - v2 `depends_on` 字符串（边界表）→ 单元素数组，**不按逗号切**（`"[[T-0002]]"` → `["[[T-0002]]"]`）；
 *  - `undefined` → `[]`；其它类型原样保留，交给校验报 wrong-type（不静默修正）。
 */
function normalizeDependsOn(value: unknown, fromV1Depends: boolean): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    return { value: value.slice(), changed: false };
  }
  if (typeof value === "string") {
    if (fromV1Depends) {
      const items = value
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      return { value: items, changed: true };
    }
    return { value: [value], changed: true };
  }
  if (value === undefined) {
    return { value: [], changed: true };
  }
  return { value, changed: false };
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * v1→v2 迁移（纯函数，不改入参）。
 * 返回 `{ok:true, frontmatter, changedKeys}`；`schemaVersion > 2` 返回 `{ok:false, reason:"future-version"}`。
 */
export function migrateV1ToV2(frontmatter: unknown): TaskMigrationResult {
  if (!isPlainRecord(frontmatter)) {
    return { ok: false, reason: "invalid-input" };
  }

  const rawVersion = frontmatter.schemaVersion ?? frontmatter.sv;
  if (typeof rawVersion === "number" && rawVersion > TASK_SCHEMA_VERSION) {
    return { ok: false, reason: "future-version" };
  }

  const changed: string[] = [];
  const migrated: Record<string, unknown> = {};

  // 1) 键改名：保持原顺序；若目标键已存在，新键优先（丢弃旧键），不制造重复键。
  for (const [key, value] of Object.entries(frontmatter)) {
    const target = V1_KEY_RENAMES[key];
    if (target === undefined) {
      migrated[key] = value;
      continue;
    }
    if (hasOwn(frontmatter, target) || hasOwn(migrated, target)) {
      continue;
    }
    migrated[target] = value;
    changed.push(target);
  }

  // 2) v1 状态词映射（open→todo、closed→done）；v2 五值原样保留。
  const status = migrated.status;
  if (typeof status === "string" && hasOwn(V1_STATUS_MAP, status)) {
    migrated.status = V1_STATUS_MAP[status];
    changed.push("status");
  }

  // 3) v1 `estimate`（字符串分钟）→ `estimate_min`（整数）。只转 v1 键，v2 的字符串视为坏值交给校验。
  if (hasOwn(frontmatter, "estimate")) {
    const estimate = migrated.estimate_min;
    if (typeof estimate === "string") {
      const trimmed = estimate.trim();
      if (/^-?\d+$/.test(trimmed)) {
        migrated.estimate_min = Number(trimmed);
        changed.push("estimate_min");
      }
    }
  }

  // 4) depends_on 归一（无该键时按卡面算法补 `[]`；有则原地改值，不新增键）。
  const fromV1Depends = hasOwn(frontmatter, "depends");
  const normalized = normalizeDependsOn(migrated.depends_on, fromV1Depends);
  if (normalized.changed) {
    changed.push("depends_on");
  }
  migrated.depends_on = normalized.value;

  // 5) 补 / 升 schemaVersion（缺失按 1 迁移，见 C-01 §5.1；1 → 2）。
  if (migrated.schemaVersion === undefined) {
    migrated.schemaVersion = TASK_SCHEMA_VERSION;
    changed.push("schemaVersion");
  } else if (typeof migrated.schemaVersion === "number" && migrated.schemaVersion < TASK_SCHEMA_VERSION) {
    migrated.schemaVersion = TASK_SCHEMA_VERSION;
    changed.push("schemaVersion");
  }

  return { ok: true, frontmatter: migrated, changedKeys: [...new Set(changed)] };
}

/**
 * 写盘计划：迁移 + 校验。只有 `ok:true` 才允许调用方写盘（C-01 §5.3 / §6，卡面「校验与写盘分离」）。
 * 未来版本 → `{ok:false, reason:"future-version"}`，磁盘零改动。
 */
export function planTaskWrite(frontmatter: unknown): TaskWritePlan {
  const migration = migrateV1ToV2(frontmatter);
  if (!migration.ok) {
    return migration;
  }
  const validation = validateTaskFrontmatter(migration.frontmatter);
  if (!validation.ok) {
    return { ok: false, reason: "invalid-frontmatter", errors: validation.errors };
  }
  return {
    ok: true,
    frontmatter: migration.frontmatter,
    changedKeys: migration.changedKeys,
    validation: { ok: true },
  };
}

export interface ParsedTaskText {
  frontmatter: Record<string, unknown>;
  body: string;
}

function parseYamlScalar(raw: string): unknown {
  const text = raw.trim();
  if (text === "") {
    return "";
  }
  if (text === "[]") {
    return [];
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    return splitInlineList(text.slice(1, -1)).map((item) => parseYamlScalar(item));
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text === "true") {
    return true;
  }
  if (text === "false") {
    return false;
  }
  if (text === "null" || text === "~") {
    return null;
  }
  if (/^-?\d+$/.test(text)) {
    return Number(text);
  }
  if (/^-?\d+\.\d+$/.test(text)) {
    return Number(text);
  }
  return text;
}

function splitInlineList(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const char of raw) {
    if (quote !== null) {
      current += char;
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

const YAML_KEY_RE = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/;

function parseYamlBlock(lines: string[]): Record<string, unknown> {
  const frontmatter: Record<string, unknown> = {};
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const match = YAML_KEY_RE.exec(trimmed);
    if (match === null) {
      continue;
    }
    const key = match[1] ?? "";
    const rest = match[2] ?? "";
    if (rest !== "") {
      frontmatter[key] = parseYamlScalar(rest);
      continue;
    }
    // 空 rest：可能是块序列（`- item` 续行），否则为空串。
    const items: string[] = [];
    let cursor = index + 1;
    while (cursor < lines.length) {
      const candidate = (lines[cursor] ?? "").trim();
      if (!candidate.startsWith("- ")) {
        break;
      }
      items.push(candidate.slice(2));
      cursor += 1;
    }
    if (items.length > 0) {
      frontmatter[key] = items.map((item) => parseYamlScalar(item));
      index = cursor - 1;
    } else {
      frontmatter[key] = "";
    }
  }
  return frontmatter;
}

/** 把整篇文本拆成 frontmatter 对象 + 正文（正文逐字节保留，供 sha256 对比）。 */
export function parseFrontmatterText(text: string): ParsedTaskText {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (match === null) {
    return { frontmatter: {}, body: text };
  }
  const block = match[1] ?? "";
  const body = text.slice(match[0].length);
  return { frontmatter: parseYamlBlock(block.split(/\r?\n/)), body };
}

/** readTask 的宿主能力：读文本 + 正文 sha256（Node / 测试 / Obsidian 都可注入）。 */
export interface TaskReadIo {
  readText(path: string): string;
  sha256(text: string): string;
}

export interface TaskReadResult {
  frontmatter: Record<string, unknown>;
  body: string;
  /** 正文（不含 frontmatter）的 sha256 十六进制串。 */
  sha256: string;
}

interface NodeRequireLike {
  (id: string): unknown;
}

/**
 * `readTask(path)` → `{frontmatter, body, sha256}`。
 * 默认 IO 走懒加载的 Node 模块（避免把 node:fs 静态打进 Obsidian 浏览器 bundle）；
 * 无 require 的宿主必须注入 `TaskReadIo`。
 */
export function readTask(path: string, io: TaskReadIo = createNodeReadIo()): TaskReadResult {
  const text = io.readText(path);
  const parsed = parseFrontmatterText(text);
  return { frontmatter: parsed.frontmatter, body: parsed.body, sha256: io.sha256(parsed.body) };
}

function createNodeReadIo(): TaskReadIo {
  const globalRequire = (globalThis as { require?: NodeRequireLike }).require;
  if (typeof globalRequire !== "function") {
    throw new Error("readTask: 当前宿主没有 require，请注入 TaskReadIo（非 Node 宿主）");
  }
  const fs = globalRequire("node:fs") as { readFileSync(path: string, encoding: string): string };
  const crypto = globalRequire("node:crypto") as {
    createHash(algorithm: string): { update(data: string): { digest(encoding: string): string } };
  };
  return {
    readText: (path) => fs.readFileSync(path, "utf8"),
    sha256: (text) => crypto.createHash("sha256").update(text).digest("hex"),
  };
}
