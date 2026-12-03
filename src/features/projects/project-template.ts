/**
 * P-32 · F5 项目模板（`newProject`，C-01 §2 追加段）。
 *
 * 字段集合固定：`type: project` + 6 个必备字段（status/priority/due/area/owner/schemaVersion），
 * 不写未知字段、不在项目笔记里存任务数组。同名已存在时 `skipped=true` 且**不碰原文件**；
 * 若同名笔记是 `type: task`，判 `F5_F9_TYPE_CLASH` 并拒写（D8-04 / 边界表第 6 行）。
 *
 * 宿主用结构化接口注入（生产 = Obsidian vault adapter，测试/证据 = 内存或磁盘替身），
 * 本文件不 import obsidian，Node 单测与 CLI 证据跑同一份实现。
 */
import {
  PROJECT_REQUIRED_FIELDS,
  PROJECT_REQUIRED_FIELD_COUNT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_TEMPLATE_KEYS,
  isValidProjectName,
  type ProjectValidationCode,
} from "./schema";

export const PROJECT_TEMPLATE_FIXTURE = "tests/fixtures/project-template.md";
export const PROJECT_FOLDER = "projects";
export const PROJECT_NAME_TOKEN = "{{name}}";

/** 与 `tests/fixtures/project-template.md` 逐字对应（单测用 fixture 对拍，避免两份漂移）。 */
export const DEFAULT_PROJECT_TEMPLATE = [
  "---",
  "type: project",
  "status: active",
  "priority: P2",
  'due: ""',
  'area: ""',
  'owner: ""',
  "schemaVersion: 2",
  "---",
  "# {{name}}",
  "",
  "项目笔记（{{name}}）。",
  "",
].join("\n");

export interface ProjectTemplateHost {
  exists(path: string): boolean | Promise<boolean>;
  read(path: string): string | Promise<string>;
  write(path: string, text: string): void | Promise<void>;
}

export interface NewProjectOptions {
  /** 模板正文；默认 `DEFAULT_PROJECT_TEMPLATE`（CLI 从 fixture 读同一文件）。 */
  template?: string;
  /** 目标文件夹（库内路径，默认 `projects`）。 */
  folder?: string;
}

export interface NewProjectResult {
  ok: boolean;
  path: string;
  /** 同名项目已存在（或同名非项目文件）时 true；第二次调用 A6 的 `skipped=1`。 */
  skipped: boolean;
  /** 成功新建 1、跳过/拒写 0。 */
  written: 0 | 1;
  /** 失败码：F5_F9_TYPE_CLASH / F5_FILE_EXISTS / F5_INVALID_NAME；成功为空串。 */
  code: ProjectValidationCode | "";
  /** 固定为 6 个项目必备字段（A6 字段集合）。 */
  fields: string[];
  keys: string[];
  text?: string;
  existingText?: string;
}

/** 把模板里的 `{{name}}` 全部替换成项目名（不解释其他占位符）。 */
export function renderProjectTemplate(template: string, name: string): string {
  return template.split(PROJECT_NAME_TOKEN).join(name);
}

/** 只读首段 frontmatter 的 `type`；解析不到返回 null（不改文件）。 */
export function frontmatterTypeOf(text: string): string | null {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") {
    return null;
  }
  const close = lines.indexOf("---", 1);
  if (close === -1) {
    return null;
  }
  for (const line of lines.slice(1, close)) {
    const match = /^type:\s*(.+?)\s*$/.exec(line);
    if (match !== null) {
      const value = (match[1] ?? "").trim();
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        return value.slice(1, -1);
      }
      if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
        return value.slice(1, -1);
      }
      return value;
    }
  }
  return null;
}

function targetFolder(folder: string): string {
  return folder
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

function failure(path: string, code: ProjectValidationCode, skipped: boolean, existingText?: string): NewProjectResult {
  return {
    ok: false,
    path,
    skipped,
    written: 0,
    code,
    fields: [...PROJECT_REQUIRED_FIELDS],
    keys: [...PROJECT_TEMPLATE_KEYS],
    ...(existingText === undefined ? {} : { existingText }),
  };
}

/**
 * 用模板新建项目。同名项目第二次调用返回 `{skipped:true, written:0}` 且原文件一个字节不动；
 * 同名任务笔记判 `F5_F9_TYPE_CLASH` 并拒写（返回 `ok:false`）。
 */
export async function newProject(
  host: ProjectTemplateHost,
  name: string,
  options: NewProjectOptions = {},
): Promise<NewProjectResult> {
  if (!isValidProjectName(name)) {
    return failure("", "F5_INVALID_NAME", false);
  }
  const folder = targetFolder(options.folder ?? PROJECT_FOLDER);
  const path = folder.length === 0 ? `${name}.md` : `${folder}/${name}.md`;

  if (await host.exists(path)) {
    const existingText = await host.read(path);
    const type = frontmatterTypeOf(existingText);
    if (type === "task") {
      // D8-04：模板写入未按 type 分流会把任务笔记改写成项目；这里拒写并保留原字节。
      return failure(path, "F5_F9_TYPE_CLASH", true, existingText);
    }
    if (type !== "project") {
      return failure(path, "F5_FILE_EXISTS", true, existingText);
    }
    return {
      ok: true,
      path,
      skipped: true,
      written: 0,
      code: "",
      fields: [...PROJECT_REQUIRED_FIELDS],
      keys: [...PROJECT_TEMPLATE_KEYS],
      existingText,
    };
  }

  const template = options.template ?? DEFAULT_PROJECT_TEMPLATE;
  const text = renderProjectTemplate(template, name);
  await host.write(path, text);
  return {
    ok: true,
    path,
    skipped: false,
    written: 1,
    code: "",
    fields: [...PROJECT_REQUIRED_FIELDS],
    keys: [...PROJECT_TEMPLATE_KEYS],
    text,
  };
}

/** 证据/单测用：模板必填字段数（应为 6）。 */
export const PROJECT_TEMPLATE_FIELD_COUNT = PROJECT_REQUIRED_FIELD_COUNT;

/** 模板默认 schemaVersion（应为 2）。 */
export const PROJECT_TEMPLATE_SCHEMA_VERSION = PROJECT_SCHEMA_VERSION;
