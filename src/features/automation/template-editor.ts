// Sunlight · ui-domains/E · 文件夹模板编辑器（工作台 automation 面板与设置页共用）。
//
// 只做「编辑 settings.automation.folderTemplates」这一件事：
// - 纯函数 `prepareFolderKey` / `applyTemplateRule` / `removeTemplateRule`（单测直接覆盖）；
// - 校验复用 `guards.validateRule`（AU01 五项：键尾斜杠 / 越界 / 值类型 / 模板存在 / 自套），
//   Windows 反斜杠经 `normalizeRulePath` 归一为 `/`；
// - `renderTemplateEditor` 渲染规则列表（每条可删）+「添加规则」表单 + 状态行；
// - **对象引用纪律（审计 E-F1）**：主插件 `saveSettings()` 每次深拷贝替换 `settings`，
//   编辑器绝不缓存 `folderTemplates` 引用，一律经 `host.getFolderTemplates()` 现取现用；
//   写盘只经注入的 `saveSettings()`，失败回滚内存。
import { validateRule, normalizeRulePath } from "./guards";
import { t } from "../../core/i18n/index";

export interface TemplateEditorHost {
  /**
   * 每次调用返回**当前** folderTemplates 对象（生产 = () => plugin.settings.automation.folderTemplates）。
   * 不能缓存引用：saveSettings 会整体替换 settings，缓存会变成陈旧对象（写丢数据）。
   */
  getFolderTemplates(): Record<string, string>;
  saveSettings(): Promise<void> | void;
  /** 模板是否存在于库内（生产 = vault.getAbstractFileByPath；单测 = 替身）。 */
  exists(path: string): boolean;
  /** 只读模式（settings schemaVersion 过高）：表单与删除都禁用。 */
  readOnly?: boolean;
  /** 每次增删成功后的回调（生产不需要；测试/刷新用）。 */
  onChanged?(): void;
}

export interface TemplateRuleResult {
  ok: boolean;
  code: "AU01" | "DUPLICATE" | "";
  reason: string;
  /** 归一化后的键（以 / 结尾）。 */
  key: string;
  template: string;
}

/** 输入归一：`\` → `/`、折叠多斜杠、去前导 `/`、自动补尾斜杠。 */
export function prepareFolderKey(raw: string): string {
  let key = normalizeRulePath(raw.trim()).replace(/^\/+/, "");
  if (key.length > 0 && !key.endsWith("/")) {
    key = `${key}/`;
  }
  return key;
}

/** 校验 + 写入 folderTemplates（不改磁盘；磁盘由调用方 saveSettings）。 */
export function applyTemplateRule(
  folderTemplates: Record<string, string>,
  rawFolder: string,
  rawTemplate: string,
  exists: (path: string) => boolean,
): TemplateRuleResult {
  const key = prepareFolderKey(rawFolder);
  const template = normalizeRulePath(rawTemplate.trim());
  const invalid = validateRule(key, template, { templateExists: exists });
  if (!invalid.ok) {
    return { ok: false, code: "AU01", reason: invalid.reason, key, template };
  }
  if (Object.prototype.hasOwnProperty.call(folderTemplates, key)) {
    return { ok: false, code: "DUPLICATE", reason: t("features.automation.c7b23494"), key, template };
  }
  folderTemplates[key] = template;
  return { ok: true, code: "", reason: "", key, template };
}

/** 删除一条规则；返回是否真的存在过。 */
export function removeTemplateRule(folderTemplates: Record<string, string>, key: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(folderTemplates, key)) {
    return false;
  }
  delete folderTemplates[key];
  return true;
}

export interface TemplateEditorView {
  refresh(): void;
}

/** 渲染规则列表 + 添加表单；返回 refresh（外部设置变更后重建）。 */
export function renderTemplateEditor(container: HTMLElement, host: TemplateEditorHost): TemplateEditorView {
  container.empty();
  const listEl = container.createDiv({ cls: "sl-template-editor-list" });
  const statusEl = container.createDiv({ cls: "sl-template-editor-status" });

  const renderRules = (): void => {
    listEl.empty();
    const rules = Object.entries(host.getFolderTemplates());
    if (rules.length === 0) {
      listEl.createDiv({ cls: "sl-template-editor-empty", text: t("core.view-kit.0a71bc4f") });
      return;
    }
    for (const [folder, template] of rules) {
      const row = listEl.createDiv({ cls: "sl-template-editor-row" });
      row.dataset.folder = folder;
      const missing = !host.exists(template);
      if (missing) {
        row.dataset.templateMissing = "1";
      }
      row.createSpan({ cls: "sl-template-editor-folder", text: folder });
      row.createSpan({ cls: "sl-template-editor-template", text: template });
      if (missing) {
        row.createSpan({ cls: "sl-template-editor-missing", text: t("core.view-kit.4c1f9cc6") });
      }
      const remove = row.createEl("button", { cls: "sl-template-editor-remove", text: t("features.automation.3755f56f") });
      remove.setAttr("type", "button");
      remove.dataset.action = "remove-rule";
      if (host.readOnly === true) {
        remove.setAttr("disabled", "true");
      }
      remove.addEventListener("click", () => {
        void (async () => {
          const templates = host.getFolderTemplates();
          removeTemplateRule(templates, folder);
          try {
            await host.saveSettings();
            statusEl.setText(t("features.automation.cdfab96f"));
          } catch (error) {
            // 保存失败：回滚**最新**对象（saveSettings 失败前可能已替换 settings，审计 E-F5 二轮）。
            host.getFolderTemplates()[folder] = template;
            statusEl.setText(t("features.automation.e0125710", { v0: String(error) }));
          }
          host.onChanged?.();
          renderRules();
        })();
      });
    }
  };

  const form = container.createDiv({ cls: "sl-template-editor-form" });
  form.createDiv({ cls: "sl-template-editor-form-title", text: t("features.automation.d2fc3228") });
  const folderInput = form.createEl("input", { type: "text" });
  folderInput.setAttr("placeholder", t("features.automation.afd04e37"));
  folderInput.setAttr("aria-label", t("features.automation.afd04e37"));
  folderInput.dataset.field = "folder";
  const templateInput = form.createEl("input", { type: "text" });
  templateInput.setAttr("placeholder", t("features.automation.c09c67b1"));
  templateInput.setAttr("aria-label", t("features.automation.c09c67b1"));
  templateInput.dataset.field = "template";
  const add = form.createEl("button", { cls: "sl-template-editor-add", text: t("features.automation.94191ce2") });
  add.setAttr("type", "button");
  add.dataset.action = "add-rule";
  if (host.readOnly === true) {
    folderInput.disabled = true;
    templateInput.disabled = true;
    add.setAttr("disabled", "true");
  }
  const submit = (): void => {
    const folder = folderInput.value;
    const template = templateInput.value;
    if (folder.trim().length === 0 || template.trim().length === 0) {
      statusEl.setText(t("features.automation.952c71e7", { v0: t("features.automation.bb3c1b9c") }));
      return;
    }
    const result = applyTemplateRule(host.getFolderTemplates(), folder, template, (path) => host.exists(path));
    if (!result.ok) {
      const detail = result.code === "DUPLICATE" ? result.reason : `${result.code} ${result.reason}`;
      statusEl.setText(t("features.automation.952c71e7", { v0: detail }));
      return;
    }
    void (async () => {
      try {
        await host.saveSettings();
        statusEl.setText(t("features.automation.cdfab96f"));
        folderInput.value = "";
        templateInput.value = "";
        host.onChanged?.();
        renderRules();
      } catch (error) {
        delete host.getFolderTemplates()[result.key];
        statusEl.setText(t("features.automation.e0125710", { v0: String(error) }));
      }
    })();
  };
  add.addEventListener("click", submit);
  form.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });

  renderRules();
  return { refresh: renderRules };
}
