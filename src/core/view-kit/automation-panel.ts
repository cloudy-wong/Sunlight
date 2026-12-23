// Sunlight · gap-closure U2 + ui-domains/E · 工作台「自动化」面板
//
// U2：只读展示 `settings.automation.folderTemplates` 与模板是否存在（模型纯函数）。
// E：面板升级为「文件夹模板编辑器」——规则列表（可删）+「添加规则」表单 + AU01 校验
//   （复用 features/automation/template-editor 的 `renderTemplateEditor`），写盘只经注入的
//   `saveSettings`；AU05/保存钩子的只读说明保留在面板页脚。
import { renderTemplateEditor } from "../../features/automation/template-editor";
import { t } from "../i18n/index";

export interface AutomationPanelHost {
  /**
   * 每次调用返回**当前** folderTemplates（生产 = () => plugin.settings.automation.folderTemplates）。
   * 不能捕获 settings 引用：saveSettings 会整体替换 settings（审计 E-F1）。
   */
  getFolderTemplates(): Record<string, string>;
  /** 落盘入口（生产 = 插件 saveSettings）；缺省时只改内存（单测）。 */
  saveSettings?(): Promise<void> | void;
  /** 模板是否存在于库内。 */
  exists(path: string): boolean;
  /** 只读模式（settings schemaVersion 过高）：编辑器禁用。 */
  readOnly?: boolean;
}

/** DOM 渲染：面板骨架（region + aria-label + 页脚）+ 模板编辑器；文案全部来自语言包。 */
export function renderAutomationPanel(body: HTMLElement, host: AutomationPanelHost): void {
  const panel = body.createDiv({ cls: "sl-automation-panel" });
  panel.setAttr("role", "region");
  panel.setAttr("aria-label", t("core.view-kit.1386a363"));

  renderTemplateEditor(panel, {
    getFolderTemplates: () => host.getFolderTemplates(),
    saveSettings: () => host.saveSettings?.(),
    exists: (path) => host.exists(path),
    readOnly: host.readOnly,
  });

  const footer = panel.createDiv({ cls: "sl-automation-footer" });
  footer.createEl("p", { text: t("core.view-kit.8add30ff") });
  footer.createEl("p", { text: t("core.view-kit.cfcb6cee") });
}
