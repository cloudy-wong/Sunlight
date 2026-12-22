// Sunlight · v1.1-completeness P1e：项目模板创建命令（把 `newProject()` 接到命令面板）
//
// 原先 `project-template.ts` 只在单测/CLI 里被调用，界面上没有入口。这里补：
//   `sunlight:new-project` → Modal 输入项目名 → `newProject()` 写库 → Notice 路径。
// 校验/写盘全部复用 `project-template.ts`（不写第二份模板逻辑）。

import { Modal, Notice, type App } from "obsidian";
import { newProject, type NewProjectResult } from "./project-template";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";

export const NEW_PROJECT_COMMAND_ID = "new-project";

export interface ProjectCommandHost {
  app: App;
  addCommand(command: { id: string; name: string; callback: () => void }): unknown;
}

/** 库内适配：`newProject` 需要 exists/read/write 三件套；生产走 `app.vault.adapter`。 */
export function projectTemplateHost(app: App): {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, text: string): Promise<void>;
} {
  const adapter = app.vault.adapter;
  return {
    exists: (path) => adapter.exists(path),
    read: (path) => adapter.read(path),
    write: (path, text) => adapter.write(path, text),
  };
}

/** 命令主体（不依赖 Modal，便于单测）：成功/失败都返回结果，失败时给 Notice。 */
export async function createProject(app: App, name: string): Promise<NewProjectResult> {
  const result = await newProject(projectTemplateHost(app), name.trim());
  if (!result.ok) {
    new Notice(t("features.projects.2c83b904", { v0: result.code }));
    return result;
  }
  new Notice(t("features.projects.822e3e47", { v0: result.path }));
  return result;
}

class NewProjectModal extends Modal {
  private value = "";

  constructor(
    app: App,
    private readonly onSubmit: (name: string) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(t("features.projects.32b98c60"));
    applyModalA11y(this);
    const input = this.contentEl.createEl("input", { type: "text" });
    input.setAttr("placeholder", t("features.projects.fc628a90"));
    input.setAttr("aria-label", t("features.projects.fc628a90"));
    input.addEventListener("input", () => {
      this.value = input.value;
    });
    input.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Enter") {
        this.submit();
      }
    });
    const actions = this.contentEl.createDiv({ cls: "modal-button-container" });
    const ok = actions.createEl("button", { text: t("features.projects.fcbd0932"), cls: "mod-cta" });
    ok.addEventListener("click", () => this.submit());
    input.focus();
  }

  private submit(): void {
    const name = this.value.trim();
    if (name.length === 0) {
      return;
    }
    this.close();
    this.onSubmit(name);
  }
}

export function registerNewProjectCommand(host: ProjectCommandHost): void {
  host.addCommand({
    id: NEW_PROJECT_COMMAND_ID,
    name: t("features.projects.32b98c60"),
    callback: () => {
      new NewProjectModal(host.app, (name) => {
        void createProject(host.app, name);
      }).open();
    },
  });
}
