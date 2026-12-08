// Sunlight · gap-closure U2：工作台「自动化」面板（模型纯函数 + DOM 渲染）
//
// 只读展示 `settings.automation.folderTemplates`（folder → template）与模板是否存在；
// 不写设置、不碰 automation 引擎/保存钩子。所有用户可见文案走 `t()`，
// key = `core.view-kit.<sha1(运行时文案)[0:8]>`（与现有 core.view-kit.* 同口径）。
import type { SunlightSettings } from "../settings/schema";
import { t } from "../i18n/index";

export interface AutomationPanelRule {
  folder: string;
  template: string;
  exists: boolean;
}

export interface AutomationPanelModel {
  rules: AutomationPanelRule[];
  hasRules: boolean;
}

export interface AutomationPanelActions {
  openSettings(): void;
}

const normalizePath = (value: string): string => value.replace(/\\/g, "/");

/** 纯函数：按 `Object.entries(folderTemplates)` 顺序出规则；反斜杠归一为 "/"，不读时钟/随机数。 */
export function buildAutomationPanelModel(
  settings: Pick<SunlightSettings, "automation">,
  exists: (path: string) => boolean,
): AutomationPanelModel {
  const rules: AutomationPanelRule[] = [];
  for (const [rawFolder, rawTemplate] of Object.entries(settings.automation.folderTemplates)) {
    const folder = normalizePath(rawFolder);
    const template = normalizePath(rawTemplate);
    rules.push({ folder, template, exists: exists(template) });
  }
  return { rules, hasRules: rules.length > 0 };
}

/** DOM 渲染：只建节点/挂事件，不读时钟/随机数；文案全部来自语言包。 */
export function renderAutomationPanel(
  body: HTMLElement,
  model: AutomationPanelModel,
  actions: AutomationPanelActions,
): void {
  const panel = body.createDiv({ cls: "sl-automation-panel" });
  panel.setAttr("role", "region");
  panel.setAttr("aria-label", t("core.view-kit.1386a363"));

  if (!model.hasRules) {
    const empty = panel.createDiv({ cls: "sl-automation-empty" });
    empty.createEl("p", { text: t("core.view-kit.0a71bc4f") });
    const button = empty.createEl("button", {
      cls: "sl-automation-button",
      text: t("core.view-kit.f318bc7b"),
    });
    button.setAttr("type", "button");
    button.addEventListener("click", () => actions.openSettings());
  }

  for (const rule of model.rules) {
    const row = panel.createDiv({ cls: "sl-automation-rule" });
    if (!rule.exists) {
      row.dataset.templateMissing = "1";
    }
    row.createSpan({ cls: "sl-automation-rule-folder", text: rule.folder });
    row.createSpan({ cls: "sl-automation-rule-template", text: rule.template });
    if (!rule.exists) {
      row.createSpan({ cls: "sl-automation-rule-missing", text: t("core.view-kit.4c1f9cc6") });
    }
  }

  const footer = panel.createDiv({ cls: "sl-automation-footer" });
  footer.createEl("p", { text: t("core.view-kit.8add30ff") });
  footer.createEl("p", { text: t("core.view-kit.cfcb6cee") });
}
