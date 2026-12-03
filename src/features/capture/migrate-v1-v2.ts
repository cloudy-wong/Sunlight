/**
 * P-18 · v1→v2 frontmatter 迁移（卡片动作 4 / 边界表第 5、6 行 / 失败模式②③）
 *
 * 口径（C-01 §5.1 / §5.2 / §5.3）：
 *  - 单遍映射：`sv`→`schemaVersion`、`depends`→`depends_on`、`estimate`→`estimate_min`、
 *    `repeat_rule`→`repeat`；`type: task` 时 `status: open`→`todo`、`closed`→`done`；补 `schemaVersion: 2`。
 *  - **不做白名单重建**：只在原文 frontmatter 的行上改名/改值/插入 `schemaVersion`，
 *    未知字段（如 `my_shelf: 待读`）、注释与其余行逐字保留（A4「原文排版未被重写」）。
 *  - 幂等判据 `targetEquals(current)`：目标文本与当前文本逐字节相同 → `MIG-SKIP-UP-TO-DATE`，
 *    一次写盘都不发生（A3 第二次 changed 必须为 0；只比 `schemaVersion` 会漏掉半迁移文件，失败模式③）。
 *  - 坏 YAML：跳过该文件并记 `MIG-SKIP-BAD-YAML`，其余继续（A5）；未来版本 `> 2` 只读跳过（C-01 §5.3 / N-01）。
 *  - 不变式：`changed + skipped.length === files.length`。
 *
 * 写盘走 `ANCHORS#VaultProcess`（`vault.process(file, fn)`）做文本级原子替换，而不是
 * `ANCHORS#processFrontMatter`：后者由平台重新序列化整个 YAML 块，会改变未知字段的排版，
 * 违反 A4「其余未声明字段…原文排版未被重写」。
 */
import { normalizeIndexPath } from "../../core/index/vault-index";

/** C-01：当前 schemaVersion。 */
export const MIGRATE_TARGET_SCHEMA_VERSION = 2 as const;

export type MigrateSkipCode =
  | "MIG-SKIP-BAD-YAML"
  | "MIG-SKIP-UP-TO-DATE"
  | "MIG-SKIP-FUTURE-VERSION"
  | "MIG-SKIP-IO-ERROR";

/** C-01 §5.1：v1 键名 → v2 键名（只在迁移层出现）。 */
export const V1_KEY_RENAMES: Readonly<Record<string, string>> = {
  sv: "schemaVersion",
  depends: "depends_on",
  estimate: "estimate_min",
  repeat_rule: "repeat",
};

/** C-01 §5.1：v1 状态词 → v2 枚举（只对 `type: task` 生效）。 */
export const V1_STATUS_MAP: Readonly<Record<string, string>> = { open: "todo", closed: "done" };

/** 迁移需要的文件句柄形状（Obsidian `TFile` 只用到 `path`）。 */
export interface MigrateFileLike {
  readonly path: string;
}

/** `app.vault` 的最小结构面：读 + 原子文本改写（ANCHORS#VaultProcess）。 */
export interface MigrateVaultLike {
  read(file: MigrateFileLike): Promise<string>;
  process(file: MigrateFileLike, fn: (data: string) => string): Promise<string>;
}

export interface MigrateAppLike {
  readonly vault: MigrateVaultLike;
}

export interface MigrateSkip {
  readonly path: string;
  readonly code: MigrateSkipCode;
}

/** 卡面接口契约：`changed + skipped.length` 恒等于输入文件数。 */
export interface MigrateResult {
  readonly changed: number;
  readonly skipped: MigrateSkip[];
}

/** 单篇迁移结果（纯函数形态，供脚本/A4 回读复用）。 */
export type NoteMigrationResult =
  | { readonly status: "changed"; readonly text: string; readonly changedKeys: string[] }
  | { readonly status: "skipped"; readonly code: MigrateSkipCode };

const TOP_LEVEL_KEY_RE = /^([A-Za-z0-9_][A-Za-z0-9_-]*):(.*)$/;

interface BlockLine {
  readonly content: string;
  readonly eol: string;
}

interface NoteParts {
  readonly head: string;
  readonly block: BlockLine[];
  readonly close: string;
  readonly body: string;
}

function toBlockLine(raw: string): BlockLine {
  const content = raw.replace(/\r?\n$/, "");
  return { content, eol: raw.slice(content.length) };
}

/** 保留行尾地切行（逐字节还原用）。 */
function splitLinesKeepEol(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") {
      out.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  if (start < text.length) {
    out.push(text.slice(start));
  }
  return out;
}

/** 拆成「`---` 行 / frontmatter 行 / 闭合 `---` 行 / 正文」；没有闭合块返回 null。 */
function splitNote(text: string): NoteParts | null {
  const lines = splitLinesKeepEol(text);
  const first = lines[0];
  if (first === undefined || first.replace(/\r?\n$/, "") !== "---") {
    return null;
  }
  let closeIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.replace(/\r?\n$/, "").trim() === "---") {
      closeIndex = index;
      break;
    }
  }
  if (closeIndex === -1) {
    return null;
  }
  return {
    head: first,
    block: lines.slice(1, closeIndex).map(toBlockLine),
    close: lines[closeIndex] ?? "---\n",
    body: lines.slice(closeIndex + 1).join(""),
  };
}

/** 最小标量解析（只用于迁移判据；不追求完整 YAML）。 */
function parseScalarText(rest: string): string | number | boolean {
  const text = rest.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?\d+$/.test(text)) {
    return Number(text);
  }
  if (text === "true" || text === "false") {
    return text === "true";
  }
  return text;
}

/** 坏 YAML 判定：未闭合（splitNote null）、tab 缩进、非 `key: value`/`- item`、顶层重复键。 */
function isBadYamlBlock(block: readonly BlockLine[]): boolean {
  const seen = new Set<string>();
  for (const line of block) {
    const content = line.content;
    const trimmed = content.trim();
    if (trimmed === "") {
      continue;
    }
    if (/^[ \t]*\t/.test(content)) {
      return true;
    }
    if (trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed.startsWith("- ")) {
      continue;
    }
    if (/^[ \t]/.test(content)) {
      // 缩进续行（块序列 / 嵌套 map）：迁移不触碰，保持原文。
      continue;
    }
    const match = TOP_LEVEL_KEY_RE.exec(content);
    if (match === null) {
      return true;
    }
    const key = match[1] ?? "";
    if (seen.has(key)) {
      return true;
    }
    seen.add(key);
  }
  return false;
}

function noteType(block: readonly BlockLine[]): string {
  for (const line of block) {
    if (/^[ \t]/.test(line.content)) {
      continue;
    }
    const match = TOP_LEVEL_KEY_RE.exec(line.content);
    if (match !== null && match[1] === "type") {
      const value = parseScalarText(match[2] ?? "");
      return typeof value === "string" ? value : String(value);
    }
  }
  return "";
}

interface TransformOutcome {
  readonly block: BlockLine[];
  readonly changedKeys: string[];
  readonly futureVersion: boolean;
}

/**
 * 单遍映射。只改目标键所在行；`schemaVersion` 缺失时插到 `type:` 行之后，其余行原样保序。
 */
function transformBlock(block: readonly BlockLine[], type: string): TransformOutcome {
  const out: BlockLine[] = [];
  const produced = new Set<string>();
  const changedKeys: string[] = [];
  let schemaSeen = false;
  let futureVersion = false;

  for (const line of block) {
    const content = line.content;
    const trimmed = content.trim();
    if (trimmed === "" || trimmed.startsWith("#") || /^[ \t]/.test(content)) {
      out.push(line);
      continue;
    }
    const match = TOP_LEVEL_KEY_RE.exec(content);
    if (match === null) {
      out.push(line);
      continue;
    }
    const key = match[1] ?? "";
    let rest = match[2] ?? "";
    const target = V1_KEY_RENAMES[key] ?? key;

    if (target === "schemaVersion") {
      schemaSeen = true;
      const value = parseScalarText(rest);
      const numeric =
        typeof value === "number" ? value : typeof value === "string" && /^-?\d+$/.test(value.trim()) ? Number(value) : null;
      if (numeric !== null && numeric > MIGRATE_TARGET_SCHEMA_VERSION) {
        futureVersion = true;
      } else if (numeric !== MIGRATE_TARGET_SCHEMA_VERSION) {
        rest = " 2";
        changedKeys.push("schemaVersion");
      }
    } else if (target === "status" && type === "task") {
      const value = parseScalarText(rest);
      const mapped = typeof value === "string" ? V1_STATUS_MAP[value] : undefined;
      if (mapped !== undefined) {
        rest = ` ${mapped}`;
        changedKeys.push("status");
      }
    } else if (target === "depends_on" && key === "depends") {
      const value = parseScalarText(rest);
      if (typeof value === "string") {
        const items = value
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
        rest = ` ${JSON.stringify(items)}`;
        changedKeys.push("depends_on");
      }
    } else if (target === "estimate_min" && key === "estimate") {
      const value = parseScalarText(rest);
      if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
        rest = ` ${Number(value)}`;
        changedKeys.push("estimate_min");
      }
    }

    if (target !== key) {
      changedKeys.push(target);
    }
    if (produced.has(target)) {
      // 目标键已存在：新旧同键时保留先出现者，旧键丢弃（不制造重复键）。
      changedKeys.push(target);
      continue;
    }
    produced.add(target);
    out.push({ content: `${target}:${rest}`, eol: line.eol });
  }

  if (!schemaSeen) {
    const eol = block[0]?.eol ?? "\n";
    const typeIndex = out.findIndex((line) => /^type:/.test(line.content));
    const insertAt = typeIndex === -1 ? 0 : typeIndex + 1;
    out.splice(insertAt, 0, { content: `${V1_KEY_RENAMES.sv ?? "schemaVersion"}: ${MIGRATE_TARGET_SCHEMA_VERSION}`, eol });
    changedKeys.push("schemaVersion");
  }

  return { block: out, changedKeys: [...new Set(changedKeys)], futureVersion };
}

/** 纯函数：一段笔记文本 → 迁移后文本 / 跳过码。幂等（目标态等值返回 UP-TO-DATE）。 */
export function migrateNoteText(text: string): NoteMigrationResult {
  const parts = splitNote(text);
  if (parts === null || isBadYamlBlock(parts.block)) {
    return { status: "skipped", code: "MIG-SKIP-BAD-YAML" };
  }
  const outcome = transformBlock(parts.block, noteType(parts.block));
  if (outcome.futureVersion) {
    return { status: "skipped", code: "MIG-SKIP-FUTURE-VERSION" };
  }
  const next = [parts.head, ...outcome.block.map((line) => line.content + line.eol), parts.close, parts.body].join("");
  if (next === text) {
    return { status: "skipped", code: "MIG-SKIP-UP-TO-DATE" };
  }
  return { status: "changed", text: next, changedKeys: outcome.changedKeys };
}

/**
 * 卡面接口契约：对 `files` 逐篇迁移；坏 YAML / 未来版本 / 目标态已等值计入 `skipped`，
 * 保证 `changed + skipped.length === files.length`。
 */
export async function migrateV1toV2(
  app: MigrateAppLike,
  files: readonly MigrateFileLike[],
): Promise<MigrateResult> {
  let changed = 0;
  const skipped: MigrateSkip[] = [];
  for (const file of files) {
    const path = normalizeIndexPath(file.path);
    let text: string;
    try {
      text = await app.vault.read(file);
    } catch {
      skipped.push({ path, code: "MIG-SKIP-IO-ERROR" });
      continue;
    }
    const result = migrateNoteText(text);
    if (result.status === "skipped") {
      skipped.push({ path, code: result.code });
      continue;
    }
    try {
      await app.vault.process(file, () => result.text);
      changed += 1;
    } catch {
      skipped.push({ path, code: "MIG-SKIP-IO-ERROR" });
    }
  }
  return { changed, skipped };
}
