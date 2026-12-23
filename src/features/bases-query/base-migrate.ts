import { asTFile } from "../../core/util/tfile";
/**
 * `.base` 版本迁移（P-14 动作 5 / 边界表两行 / OPEN-15 改判：sidecar 版本锚点）。
 *
 * 耐久锚点是 **sidecar**：与 `.base` 同目录同名、后缀 `.meta.json`（`Bases/Tasks-done.meta.json`）。
 * 平台在关闭 `.base` leaf 时会用自己的 YAML 序列化器回写整份文件，首行注释 `# sunlight:queryVersion=N`
 * 会被丢弃（首轮对照 217B→189B：`QA/P-14/.tmp/a5-close-write.out.json`；本轮 471B→421B：`QA/P-14/base-yaml.json`、`base-migrate.json`，
 * 后者 = 注释 26B + 单引号规范化 4B + `views.order/sort` 的 `note.` 前缀 20B），所以注释只作「同源可读的旧锚点」：
 * - sidecar 存在 → 以 sidecar 的 `queryVersion` 为准（平台回写丢注释也不会重放迁移）；
 * - sidecar 缺失 → 回落到首行注释（缺失 = 0），迁移后同时补首行与 sidecar；
 * - 版本 < 1 → 只重写首行，删掉首行后的部分逐字节保留，并写 sidecar `queryVersion=1`；
 * - 版本 ≥ 1 → 不写 `.base`、不写 sidecar（幂等，mtime 不抖）；
 * - YAML 坏（如 `filters:` 后用 tab 缩进）→ `{ok:false, reason:"bad-base-yaml"}`，不覆盖原文件。
 *
 * `planBaseMigration` 是纯函数（YAML 解析器由调用方注入）；`baseMigrate` 才碰 `Vault.process`（原子读改写）。
 */
import { parseYaml, type App, type EventRef, type TAbstractFile, type TFile } from "obsidian";

export const BASE_QUERY_VERSION = 1 as const;
export const BASE_VERSION_PREFIX = "# sunlight:queryVersion=";
/** P-14 A5（OPEN-15 改判）：同目录同名 + `.meta.json` 的 sidecar 版本锚点。 */
export const BASE_SIDECAR_SUFFIX = ".meta.json";

export type YamlParser = (raw: string) => unknown;

export interface MigrationPlan {
  ok: true;
  from: number;
  to: 1;
  rewritten: boolean;
  next: string;
}

export interface MigrationFailure {
  ok: false;
  reason: "bad-base-yaml";
}

export type MigrationPlanResult = MigrationPlan | MigrationFailure;

export interface BaseMigrationResult {
  ok: boolean;
  from: number;
  to: number;
  rewritten: boolean;
  /** sidecar 是否被写（A5 的「由 0 升到 1」看这个字段 + sidecar 内容）。 */
  sidecarUpdated: boolean;
  sidecarPath: string;
  reason: string;
}

/** sidecar 内容：只用查询版本 + 迁移来源 + 时间戳，不参与 `.base` 的 YAML 契约三键。 */
export interface BaseSidecar {
  queryVersion: number;
  from: number;
  migratedAt: string;
}

/** sidecar 路径：与 `.base` 同目录同名，后缀换成 `.meta.json`。 */
export function baseSidecarPath(basePath: string): string {
  const stem = basePath.toLowerCase().endsWith(".base") ? basePath.slice(0, basePath.length - ".base".length) : basePath;
  return `${stem}${BASE_SIDECAR_SUFFIX}`;
}

/** 读 sidecar；不存在或不可解析 → null（等价于版本 0）。 */
export async function readBaseSidecar(app: App, basePath: string): Promise<BaseSidecar | null> {
  const file = app.vault.getAbstractFileByPath(baseSidecarPath(basePath));
  const target = asTFile(file);
  if (target === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(await app.vault.read(target)) as Partial<BaseSidecar> | null;
    const version = parsed !== null && typeof parsed.queryVersion === "number" && Number.isFinite(parsed.queryVersion) ? parsed.queryVersion : 0;
    return {
      queryVersion: version,
      from: parsed !== null && typeof parsed.from === "number" ? parsed.from : 0,
      migratedAt: parsed !== null && typeof parsed.migratedAt === "string" ? parsed.migratedAt : "",
    };
  } catch {
    return null;
  }
}

/** 写 sidecar（存在则 `Vault.modify` 覆盖，不存在则 `Vault.create`）；失败不阻断迁移主流程。 */
async function writeBaseSidecar(app: App, basePath: string, sidecar: BaseSidecar): Promise<boolean> {
  const path = baseSidecarPath(basePath);
  const data = `${JSON.stringify({ base: basePath, ...sidecar }, null, 2)}\n`;
  try {
    const file = app.vault.getAbstractFileByPath(path);
    const target = asTFile(file);
    if (target === null) {
      await app.vault.create(path, data);
    } else {
      await app.vault.modify(target, data);
    }
    return true;
  } catch (error) {
    console.warn("[sunlight] 写 .base sidecar 失败", error);
    return false;
  }
}

/** 读首行版本注释；不是版本注释 → 视为 0。 */
export function detectQueryVersion(text: string): number {
  const newline = text.indexOf("\n");
  const firstLine = (newline === -1 ? text : text.slice(0, newline)).trim();
  if (!firstLine.startsWith(BASE_VERSION_PREFIX)) {
    return 0;
  }
  const raw = firstLine.slice(BASE_VERSION_PREFIX.length);
  return /^\d+$/.test(raw) ? Number(raw) : 0;
}

/** 拆出「首行 + 其余部分」；其余部分逐字节保留（含换行风格）。 */
function splitFirstLine(text: string): { firstLine: string; rest: string } {
  const newline = text.indexOf("\n");
  if (newline === -1) {
    return { firstLine: text, rest: "" };
  }
  return { firstLine: text.slice(0, newline), rest: text.slice(newline + 1) };
}

/**
 * 迁移计划：先解析 YAML（坏 → bad-base-yaml），再比对版本，相同即跳过（D8-04：先读后比）。
 * `parse` 必须是平台同源解析器；注入是为了让单测能替换掉平台。
 */
export function planBaseMigration(text: string, parse: YamlParser): MigrationPlanResult {
  try {
    parse(text);
  } catch {
    return { ok: false, reason: "bad-base-yaml" };
  }
  const from = detectQueryVersion(text);
  if (from >= BASE_QUERY_VERSION) {
    return { ok: true, from, to: BASE_QUERY_VERSION, rewritten: false, next: text };
  }
  const { firstLine, rest } = splitFirstLine(text);
  // 首行不是版本注释时，整份原文都是 body（不能把真正的 YAML 首行当注释丢掉）。
  const body = firstLine.trim().startsWith(BASE_VERSION_PREFIX) ? rest : text;
  const next = `${BASE_VERSION_PREFIX}${BASE_QUERY_VERSION}\n${body}`;
  return { ok: true, from, to: BASE_QUERY_VERSION, rewritten: true, next };
}

/** 平台入口：`baseMigrate(app, path | TFile)`；原子替换用 `Vault.process`。 */
export async function baseMigrate(app: App, target: string | TFile): Promise<BaseMigrationResult> {
  const file = typeof target === "string" ? app.vault.getAbstractFileByPath(target) : target;
  const sidecarPath = baseSidecarPath(typeof target === "string" ? target : target.path);
  const notFound: BaseMigrationResult = { ok: false, from: 0, to: BASE_QUERY_VERSION, rewritten: false, sidecarUpdated: false, sidecarPath, reason: "base-not-found" };
  if (file === null || !("extension" in file)) {
    return notFound;
  }
  const baseFile = asTFile(file);
  if (baseFile === null) {
    return notFound;
  }
  const original = await app.vault.read(baseFile);
  const plan = planBaseMigration(original, parseYaml);
  if (!plan.ok) {
    return { ...notFound, reason: plan.reason };
  }
  // 先读后比（D8-04）：sidecar 是耐久锚点，缺失时回落到首行注释。
  const anchored = await readBaseSidecar(app, baseFile.path);
  const from = anchored === null ? plan.from : Math.max(anchored.queryVersion, plan.from);
  if (from >= BASE_QUERY_VERSION) {
    return { ok: true, from, to: BASE_QUERY_VERSION, rewritten: false, sidecarUpdated: false, sidecarPath, reason: "" };
  }
  const after = plan.next === original ? original : await app.vault.process(baseFile, (data) => (data === original ? plan.next : data));
  const sidecarUpdated = await writeBaseSidecar(app, baseFile.path, {
    queryVersion: BASE_QUERY_VERSION,
    from,
    migratedAt: new Date().toISOString(),
  });
  return { ok: true, from, to: BASE_QUERY_VERSION, rewritten: after !== original, sidecarUpdated, sidecarPath, reason: "" };
}

/** 迁移事件队列（证据读 `globalThis.__SL_BASE_MIGRATIONS__`，同 P-09 的 metrics 口径）。 */
export interface BaseMigrationEvent extends BaseMigrationResult {
  path: string;
  at: number;
}

export interface MigrationHost {
  app: App;
  registerEvent(event: EventRef): void;
}

/**
 * 打开任意 `.base` 时先做一次版本迁移（不依赖视图类型：内置 table 视图也要迁移）。
 * 幂等：版本已是最新则 `baseMigrate` 不写盘，mtime 不抖。
 */
export function attachBaseMigration(host: MigrationHost): void {
  host.registerEvent(
    host.app.workspace.on("file-open", (file: TAbstractFile | null) => {
      if (file === null || !("extension" in file) || file.extension !== "base") {
        return;
      }
      const baseFile = asTFile(file);
      if (baseFile === null) {
        return;
      }
      void baseMigrate(host.app, baseFile).then((outcome) => {
        const queue = ((window as unknown as Record<string, unknown>).__SL_BASE_MIGRATIONS__ ?? []) as BaseMigrationEvent[];
        queue.push({ path: baseFile.path, at: Date.now(), ...outcome });
        (window as unknown as Record<string, unknown>).__SL_BASE_MIGRATIONS__ = queue;
      });
    }),
  );
}
