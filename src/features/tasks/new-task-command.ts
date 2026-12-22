/**
 * G2-04 · 契约命令 `new-task`（`devkit/D1.md:84` 声明的命令 id 之一）。
 *
 * 之前 `emptyTaskFrontmatter()` 只在单测里被调用，命令面板没有「新建任务」入口；
 * 这里按 `new-project` 的同构做法补：`sunlight:new-task` → Modal 输入标题 →
 * 写 `tasks/<标题>.md`（frontmatter = C-01 §5.3 的 8 个必备键，不写未知字段）。
 *
 * 校验/序列化全部复用 `./schema`（不写第二份模板逻辑）；本文件不 import 其他 feature。
 */
import { Modal, Notice, stringifyYaml, type App } from "obsidian";
import { TASK_REQUIRED_KEYS, emptyTaskFrontmatter } from "./schema";
import { validateCustomFieldValue } from "./custom-fields";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";
import type { PreferenceAdapter } from "../../core/prefs";
import type { CustomFieldPreference } from "../../core/prefs/schema";

export const NEW_TASK_COMMAND_ID = "new-task";
/** 任务笔记目录（与 `projects/` 同构；dev-vault 既有语料即 `tasks/`）。 */
export const TASK_FOLDER = "tasks";

export interface NewTaskHost {
  exists(path: string): boolean | Promise<boolean>;
  read(path: string): string | Promise<string>;
  write(path: string, text: string): void | Promise<void>;
}

export type NewTaskCode = "" | "F9_INVALID_NAME" | "F9_FILE_EXISTS" | "F9_F5_TYPE_CLASH" | "F9_CUSTOM_INVALID";

/** T34：新建任务时可一并写入的自定义字段值（只接受偏好中已声明的定义）。 */
export interface NewTaskCustomInput {
  readonly definitions: readonly CustomFieldPreference[];
  readonly values: Readonly<Record<string, string>>;
}

export interface NewTaskResult {
  ok: boolean;
  path: string;
  /** 成功新建 1、拒写 0。 */
  written: 0 | 1;
  /** 失败码：F9_INVALID_NAME / F9_FILE_EXISTS / F9_F5_TYPE_CLASH；成功为空串。 */
  code: NewTaskCode;
  text?: string;
}

/** 与 `projects/schema.ts` 的 `isValidProjectName` 同规则（跨域不可 import，按契约复制一份）。 */
export function isValidTaskName(name: string): boolean {
  if (typeof name !== "string") {
    return false;
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed !== name) {
    return false;
  }
  if (trimmed.length > 64) {
    return false;
  }
  if (/[\\/:*?"<>|[\]{}#^]/.test(trimmed)) {
    return false;
  }
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    return false;
  }
  return true;
}

/** 只读首段 frontmatter 的 `type`；解析不到返回 null（与 `project-template` 同义，不 import 以避跨域）。 */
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

/** 任务笔记正文：`emptyTaskFrontmatter()` 的 8 个必备键（键序固定）+ 自定义字段 + `# 标题`。 */
export function taskNoteText(
  name: string,
  customFields: ReadonlyArray<{ readonly key: string; readonly value: unknown }> = [],
): string {
  const frontmatter = emptyTaskFrontmatter();
  const lines = ["---"];
  for (const key of TASK_REQUIRED_KEYS) {
    const value = frontmatter[key];
    if (Array.isArray(value)) {
      lines.push(`${key}: []`);
    } else if (typeof value === "string") {
      lines.push(value === "" ? `${key}: ""` : `${key}: ${value}`);
    } else {
      lines.push(`${key}: ${String(value)}`);
    }
  }
  for (const field of customFields) {
    if (field.value === undefined) {
      continue;
    }
    const yaml = stringifyYaml({ [field.key]: field.value }).replace(/\r?\n$/, "");
    if (yaml.length > 0) {
      lines.push(...yaml.split(/\r?\n/));
    }
  }
  lines.push("---", "", `# ${name}`, "");
  return lines.join("\n");
}

function normalizeFolder(folder: string): string {
  return folder
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

/**
 * 命令主体（不依赖 Modal，便于单测）：成功/失败都返回结果，失败时给 Notice。
 * `folder` 默认 `tasks`；同名文件存在时一律不覆盖。
 */
export async function createTask(
  app: App,
  name: string,
  folder: string = TASK_FOLDER,
  custom?: NewTaskCustomInput,
): Promise<NewTaskResult> {
  const host: NewTaskHost = {
    exists: (path) => app.vault.adapter.exists(path),
    read: (path) => app.vault.adapter.read(path),
    write: (path, text) => app.vault.adapter.write(path, text),
  };
  return newTask(host, name, folder, custom);
}

/** 纯实现（宿主注入）：校验 → 冲突判定 → 写盘。 */
export async function newTask(
  host: NewTaskHost,
  name: string,
  folder: string = TASK_FOLDER,
  custom?: NewTaskCustomInput,
): Promise<NewTaskResult> {
  const path = `${normalizeFolder(folder)}/${name}.md`;
  if (!isValidTaskName(name)) {
    new Notice(t("features.tasks.5b5adb7a", { v0: "F9_INVALID_NAME" }));
    return { ok: false, path, written: 0, code: "F9_INVALID_NAME" };
  }
  if (await host.exists(path)) {
    const existing = await host.read(path);
    const code: NewTaskCode = frontmatterTypeOf(existing) === "task" ? "F9_FILE_EXISTS" : "F9_F5_TYPE_CLASH";
    new Notice(t("features.tasks.5b5adb7a", { v0: code }));
    return { ok: false, path, written: 0, code };
  }
  const extras: Array<{ key: string; value: unknown }> = [];
  if (custom !== undefined) {
    for (const definition of custom.definitions) {
      const raw = custom.values[definition.key] ?? "";
      const parsed = validateCustomFieldValue(definition.type, raw);
      if (!parsed.ok) {
        new Notice(parsed.message);
        return { ok: false, path, written: 0, code: "F9_CUSTOM_INVALID" };
      }
      if (parsed.value !== undefined) {
        extras.push({ key: definition.key, value: parsed.value });
      }
    }
  }
  const text = taskNoteText(name, extras);
  await host.write(path, text);
  new Notice(t("features.tasks.1d00ebb6", { v0: path }));
  return { ok: true, path, written: 1, code: "", text };
}

/** 装配接口（与 `registerNewProjectCommand` 同形）。 */
export interface TaskCommandHost {
  app: App;
  addCommand(command: { id: string; name: string; callback: () => void }): unknown;
  /** T34：偏好适配器；缺省时新建任务表单不渲染自定义字段。 */
  prefs?: PreferenceAdapter;
}

class NewTaskModal extends Modal {
  private value = "";
  private readonly customValues: Record<string, string> = {};
  private errorEl: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly onSubmit: (name: string, customValues: Record<string, string>) => void,
    private readonly customFields: readonly CustomFieldPreference[] = [],
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(t("features.tasks.6b717cac"));
    applyModalA11y(this);
    const input = this.contentEl.createEl("input", { type: "text", cls: "sl-new-task-title" });
    input.setAttr("placeholder", t("features.tasks.2e304698"));
    input.setAttr("aria-label", t("features.tasks.2e304698"));
    input.addEventListener("input", () => {
      this.value = input.value;
    });
    input.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Enter") {
        this.submit();
      }
    });
    if (this.customFields.length > 0) {
      const customWrap = this.contentEl.createDiv({ cls: "sl-new-task-custom-fields" });
      for (const field of this.customFields) {
        const row = customWrap.createDiv({ cls: "sl-new-task-custom-row" });
        const label = row.createEl("label", { text: field.label });
        const customInput = row.createEl("input", {
          attr: {
            type: "text",
            "data-new-task-custom": field.key,
            "aria-label": field.label,
          },
        });
        customInput.id = `sl-new-task-custom-${field.key}`;
        label.htmlFor = customInput.id;
        if (field.description !== undefined && field.description.length > 0) {
          customInput.setAttr("placeholder", field.description);
        }
        customInput.addEventListener("input", () => {
          this.customValues[field.key] = customInput.value;
        });
        customInput.addEventListener("keydown", (event: KeyboardEvent) => {
          if (event.key === "Enter") {
            this.submit();
          }
        });
      }
    }
    this.errorEl = this.contentEl.createDiv({ cls: "sl-new-task-error", attr: { role: "alert" } });
    const actions = this.contentEl.createDiv({ cls: "modal-button-container" });
    const ok = actions.createEl("button", { text: t("features.tasks.fcbd0932"), cls: "mod-cta" });
    ok.addEventListener("click", () => this.submit());
    input.focus();
  }

  private submit(): void {
    const name = this.value.trim();
    if (name.length === 0) {
      return;
    }
    for (const field of this.customFields) {
      const parsed = validateCustomFieldValue(field.type, this.customValues[field.key] ?? "");
      if (!parsed.ok) {
        if (this.errorEl !== null) {
          this.errorEl.setText(`${field.label}：${parsed.message}`);
        }
        return;
      }
    }
    if (this.errorEl !== null) {
      this.errorEl.setText("");
    }
    this.close();
    this.onSubmit(name, { ...this.customValues });
  }
}

/** `plan.tasks === true` 时由 `main.ts` 调用一次。 */
export function registerNewTaskCommand(host: TaskCommandHost): void {
  host.addCommand({
    id: NEW_TASK_COMMAND_ID,
    name: t("features.tasks.6b717cac"),
    callback: () => {
      void (async () => {
        let definitions: readonly CustomFieldPreference[] = [];
        try {
          const loaded = await host.prefs?.load();
          definitions = loaded?.prefs.customFields ?? [];
        } catch {
          definitions = [];
        }
        new NewTaskModal(
          host.app,
          (name, customValues) => {
            void createTask(host.app, name, TASK_FOLDER, { definitions, values: customValues });
          },
          definitions,
        ).open();
      })();
    },
  });
}
