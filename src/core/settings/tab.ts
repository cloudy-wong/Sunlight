import { stringifyUnknown } from "../util/stringify";
// Sunlight · 设置页（C-03 §6 映射 + 卡 P-09 动作 6）
// 硬规则：14 个 flag 各渲染一行开关（false 也渲染，可点开）；data-flag 只在开启时写，
// 关闭行写 data-flag-off。这样默认 14 行、[data-flag] 计数=开启数，A3 的 tasks=false 时计数仍为 0。
// 外部变更只重建受影响的 flag 分组；纯值变更走 syncValues()，不重建 DOM、不抢焦点。
import { Modal, Notice, PluginSettingTab, Setting, type App, type Plugin, type SettingDefinitionItem } from "obsidian";
import { DOMAIN_FLAGS, type DomainFlag, type SunlightSettings } from "./schema";
import { DOMAIN_TITLE_KEYS } from "../view-kit/domain-copy";
import { renderTemplateEditor } from "../../features/automation/template-editor";
import { docsEnabled, renderDocsSettings } from "../../features/docs/doc-schema";
import { parseLedgerRulesText, serializeLedgerRules } from "../../features/life-os/ledger-rules";
import {
  OURA_CONFIRM_TEXT,
  disableOuraDirect,
  enableOuraDirect,
  ouraDirectStatus,
  type OuraDirectDecision,
  type OuraDirectResult,
} from "../../features/life-os/oauth";
import type { NetworkGuard } from "../../features/life-os/network-guard";
import { t } from "../i18n/index";
import { applyModalA11y } from "../a11y/dialog";
import { FIELD_TYPE_VALUES, type FieldType } from "../fields";
import {
  PreferenceAdapter,
  PreferenceError,
  type CustomFieldPreference,
  type PreferenceIssue,
  type PreferenceLoadStatus,
  type SunlightPreferences,
} from "../prefs";
import {
  addCustomField,
  removeCustomField,
  updateCustomField,
  type CustomFieldResult,
} from "../../features/tasks/custom-fields";

export interface SunlightSettingsHost extends Plugin {
  settings: SunlightSettings;
  readOnly: boolean;
  saveSettings(): Promise<void>;
  /**
   * P-65 · 设置页「Oura 健康数据」开关的生产开启入口：`enableOuraDirect({confirm:true})` 用的
   * 同一份 `NetworkGuard`（唯一出网封装）。缺失时开关禁用并提示，不静默改成裸布尔。
   */
  ouraGuard?: NetworkGuard;
  /** P-65 · 直连开启成功后把 ADR-17 追加进 `DECISIONS.md`（库内留痕）。 */
  recordOuraDecision?(decision: OuraDirectDecision): Promise<string>;
  /** T34：偏好文件适配器；与任务表格共用同一实例。缺失时自定义字段管理区显示不可用。 */
  prefs?: PreferenceAdapter;
}

/** 有可编辑设置项的段；其余 flag 只呈现开关行（docs 段由 renderDocsSettings 渲染，ledger 段随 lifeOs 开关）。 */
const FLAG_SECTIONS: Partial<Record<DomainFlag, "capture" | "tasks" | "automation" | "docs" | "ledger">> = {
  capture: "capture",
  tasks: "tasks",
  automation: "automation",
  docs: "docs",
  lifeOs: "ledger",
};

type SectionKey = "flags" | "capture" | "tasks" | "automation" | "privacy" | "docs" | "ledger";
type ControlKind = "number" | "text" | "boolean" | "select";

interface TrackedControl {
  el: HTMLElement;
  kind: ControlKind;
}

const SECTION_TITLES: Record<SectionKey, string> = {
  flags: "core.settings.728ecc14",
  capture: "core.settings.74a2bb72",
  tasks: "core.settings.3172b317",
  automation: "core.settings.90e4e9bd",
  privacy: "core.settings.4334e71f",
  docs: "core.settings.10691272",
  ledger: "core.settings.13887dbf",
};

/** `ToggleComponent.toggleEl` 是 `<label class="checkbox-container">`，真正的状态在内部 `<input>` 上。 */
function toggleInputEl(toggle: { toggleEl: HTMLElement }): HTMLElement {
  return toggle.toggleEl.querySelector("input") ?? toggle.toggleEl;
}

interface PreferencesConfirmOptions {
  readonly title: string;
  readonly lines: readonly string[];
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly onConfirm: () => Promise<void> | void;
}

/** T35 · 偏好重置/恢复确认框：明确影响范围，确认后才改偏好文件。 */
class PreferencesConfirmModal extends Modal {
  private readonly options: PreferencesConfirmOptions;

  constructor(app: App, options: PreferencesConfirmOptions) {
    super(app);
    this.options = options;
  }

  override onOpen(): void {
    this.titleEl.setText(this.options.title);
    this.contentEl.empty();
    for (const line of this.options.lines) {
      this.contentEl.createEl("p", { text: line });
    }
    const actions = this.contentEl.createDiv({ cls: "sl-settings-confirm-actions" });
    const cancelButton = actions.createEl("button", {
      text: this.options.cancelLabel,
      attr: { type: "button" },
    });
    cancelButton.addEventListener("click", () => this.close());
    const confirmButton = actions.createEl("button", {
      cls: "mod-warning",
      text: this.options.confirmLabel,
      attr: { type: "button" },
    });
    confirmButton.addEventListener("click", () => {
      this.close();
      void this.options.onConfirm();
    });
    applyModalA11y(this, this.options.title);
    confirmButton.focus();
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class SunlightSettingTab extends PluginSettingTab {
  private readonly host: SunlightSettingsHost;
  private readonly groupEls = new Map<SectionKey, HTMLElement>();
  private readonly controls = new Map<string, TrackedControl>();
  /** B2：账本段两个“非标量”控件由 syncValues 单独同步（textarea / 逗号分隔账户）。 */
  private ledgerRulesEl: HTMLTextAreaElement | null = null;
  private ledgerAccountsEl: HTMLInputElement | null = null;
  /** T34 自定义字段：设置页只操作偏好文件，不写任务笔记。 */
  private preferences: SunlightPreferences | null = null;
  private preferencesReadOnly = false;
  private preferencesLoading = false;
  private preferencesStatus: PreferenceLoadStatus | null = null;
  private preferencesIssues: readonly PreferenceIssue[] = [];
  private preferencesRecoveryExists = false;
  private preferencesActionError: string | null = null;
  private preferencesActionBusy = false;
  private customFieldsHostEl: HTMLElement | null = null;
  private preferencesRecoveryHostEl: HTMLElement | null = null;
  private customFieldEditing: { mode: "add" } | { mode: "edit"; key: string } | null = null;
  private customFieldDraft: { key: string; label: string; type: FieldType; description: string } = {
    key: "",
    label: "",
    type: "string",
    description: "",
  };
  private customFieldDeleteKey: string | null = null;
  private customFieldError: string | null = null;

  constructor(host: SunlightSettingsHost) {
    super(host.app, host);
    this.host = host;
  }

  /**
   * Obsidian 1.13+ 设置搜索入口。本页分组与控件是动态命令式渲染，minAppVersion=1.10.2 仍需
   * 保留 `display()`；返回空列表让平台继续走命令式渲染（非空时平台会完全接管并跳过 display）。
   */
  override getSettingDefinitions(): SettingDefinitionItem[] {
    return [];
  }

  override display(): void {
    // Obsidian 在 data.json 外部变更后会自己 renderTab→display；先记住焦点，渲染后还原，
    // 这样「正在编辑设置页时外部变更」不会把焦点丢到 body（P-09 边界表第 4 行）。
    const ownerDoc = this.containerEl.ownerDocument;
    const active = ownerDoc.activeElement as HTMLElement | null;
    const activeSetting = active?.closest?.("[data-setting]") as HTMLElement | null;
    const focusKey = activeSetting?.dataset.setting ?? null;
    let selection: [number, number] | null = null;
    if (active !== null && active.tagName === "INPUT") {
      const input = active as HTMLInputElement;
      if (input.type !== "number" && input.type !== "checkbox") {
        try {
          selection = [input.selectionStart ?? 0, input.selectionEnd ?? 0];
        } catch {
          selection = null;
        }
      }
    }
    this.groupEls.clear();
    this.controls.clear();
    this.ledgerRulesEl = null;
    this.ledgerAccountsEl = null;
    this.customFieldsHostEl = null;
    this.preferencesRecoveryHostEl = null;
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("sunlight-settings");
    new Setting(containerEl).setName(t("core.settings.f3e4f52f")).setHeading();

    if (this.host.readOnly) {
      const notice = containerEl.createDiv({ cls: "sl-settings-notice" });
      notice.createEl("strong", { text: "SL-SET-002" });
      notice.createSpan({ text: t("core.settings.880883a7") });
    }

    for (const key of ["flags", "capture", "tasks", "ledger", "automation", "privacy", "docs"] as SectionKey[]) {
      const group = containerEl.createDiv({ cls: "sl-settings-group" });
      group.dataset.group = key;
      this.groupEls.set(key, group);
      this.renderGroup(key);
    }
    // T35 · 偏好与恢复：偏好文件（非 data.json / 非任务笔记）的重置与恢复入口。
    const recoveryGroup = containerEl.createDiv({ cls: "sl-settings-group sl-settings-recovery" });
    recoveryGroup.dataset.group = "preferences";
    this.preferencesRecoveryHostEl = recoveryGroup.createDiv({ cls: "sl-settings-preferences" });
    this.renderPreferencesRecovery(this.preferencesRecoveryHostEl);

    if (focusKey !== null) {
      const control = containerEl.querySelector(
        `[data-setting="${focusKey}"] input, [data-setting="${focusKey}"] select`,
      );
      if (control !== null && control.tagName !== undefined) {
        const controlEl = control as HTMLElement;
        controlEl.focus();
        if (selection !== null && controlEl.tagName === "INPUT") {
          try {
            (controlEl as HTMLInputElement).setSelectionRange(selection[0], selection[1]);
          } catch {
            // 数字输入框不支持 selection，忽略。
          }
        }
      }
    }
    if (this.host.prefs !== undefined) {
      void this.loadPreferencesForCustomFields();
    }
  }

  /** onExternalSettingsChange 后调用：flag 变更只重建受影响分组；纯值变更不重建。 */
  applyExternalChange(previousFlags: Record<DomainFlag, boolean>): void {
    if (!this.containerEl.isConnected) {
      return;
    }
    const changed = DOMAIN_FLAGS.filter((flag) => previousFlags[flag] !== this.host.settings.flags[flag]);
    if (changed.length === 0) {
      this.syncValues();
      return;
    }
    this.rebuildGroup("flags");
    for (const flag of changed) {
      const section = FLAG_SECTIONS[flag];
      if (section) {
        this.rebuildGroup(section);
      }
    }
    this.syncValues();
  }

  private rebuildGroup(key: SectionKey): void {
    const group = this.groupEls.get(key);
    if (!group) {
      return;
    }
    for (const [trackedKey, tracked] of this.controls) {
      if (!tracked.el.isConnected) {
        this.controls.delete(trackedKey);
      }
    }
    group.empty();
    this.renderGroup(key);
  }

  private renderGroup(key: SectionKey): void {
    const group = this.groupEls.get(key);
    if (!group) {
      return;
    }
    if (key === "docs") {
      // 与 registerView / addCommand 同一判定（C-03 §4.4 三处同时移除）。
      if (!docsEnabled(this.host.settings)) {
        return;
      }
    } else if (key === "ledger") {
      // B2：`ledger.*` → `flags.lifeOs`（C-03 §6 映射）。
      if (this.host.settings.flags.lifeOs !== true) {
        return;
      }
    } else if (key !== "privacy" && key !== "flags" && !this.host.settings.flags[key]) {
      return;
    }
    this.renderSection(key, group);
  }

  private renderSection(key: SectionKey, group: HTMLElement): void {
    new Setting(group).setName(t(SECTION_TITLES[key])).setHeading();
    if (key === "flags") {
      this.renderFlags(group);
    } else if (key === "capture") {
      this.renderCapture(group);
    } else if (key === "tasks") {
      this.renderTasks(group);
    } else if (key === "automation") {
      this.renderAutomation(group);
    } else if (key === "ledger") {
      this.renderLedger(group);
    } else if (key === "docs") {
      renderDocsSettings(group, this.host.settings);
    } else {
      this.renderPrivacy(group);
    }
  }

  private renderFlags(group: HTMLElement): void {
    for (const flag of DOMAIN_FLAGS) {
      const enabled = this.host.settings.flags[flag] === true;
      const setting = new Setting(group).setName(t(DOMAIN_TITLE_KEYS[flag])).setClass("sl-flag-row");
      // A3：false 行仍保留开关（可点开），但不写 data-flag，改写到 data-flag-off。
      // 故 [data-flag="tasks"]=0 与「每 flag 一行」同时成立；[data-flag] 计数=开启数。
      if (enabled) {
        setting.settingEl.dataset.flag = flag;
      } else {
        setting.settingEl.dataset.flagOff = flag;
      }
      setting.addToggle((toggle) => {
        toggle.setValue(enabled);
        toggle.setDisabled(this.host.readOnly);
        toggleInputEl(toggle).setAttribute("aria-label", t(DOMAIN_TITLE_KEYS[flag]));
        toggle.onChange(async (value) => {
          if (this.host.readOnly) {
            return;
          }
          this.host.settings.flags[flag] = value;
          await this.host.saveSettings();
          this.rebuildGroup("flags");
          const section = FLAG_SECTIONS[flag];
          if (section) {
            this.rebuildGroup(section);
          }
        });
      });
    }
  }

  private renderCapture(group: HTMLElement): void {
    this.addNumber(group, "capture.dedupeWindowDays", "去重窗口（天）", "0…365；0 = 不去重", 0, 365);
    this.addText(group, "capture.defaultFolder", "默认收件文件夹", "库内相对路径，无前导 / 与 ..", 128);
  }

  private renderTasks(group: HTMLElement): void {
    this.addNumber(group, "tasks.tablePageSize", "每页行数", "整数 50…1000（C-03 tasks.tablePageSize）", 50, 1000);
    this.addDropdown(group, "tasks.dependencyShift", "依赖日期顺延", "workday / calendar", {
      workday: "工作日",
      calendar: "自然日",
    });
    this.addNumber(group, "tasks.undoDepth", "撤销深度", "整数 1…50", 1, 50);
    this.customFieldsHostEl = group.createDiv({ cls: "sl-settings-custom-fields" });
    this.renderCustomFields(this.customFieldsHostEl);
  }

  private renderAutomation(group: HTMLElement): void {
    // ui-domains/E：文件夹模板在设置页直接编辑（与工作台 automation 面板同一编辑器）。
    const editorGroup = group.createDiv({ cls: "sl-settings-editor-host" });
    renderTemplateEditor(editorGroup, {
      // 审计 E-F1：不缓存引用——saveSettings 会整体替换 settings，这里每次现取。
      getFolderTemplates: () => this.host.settings.automation.folderTemplates,
      saveSettings: () => this.host.saveSettings(),
      exists: (path) => this.app.vault.getAbstractFileByPath(path) !== null,
      readOnly: this.host.readOnly,
    });
    this.addToggle(group, "automation.formatOnSave", "保存时格式化", "检测到 Linter 时默认关闭");
    this.addToggle(group, "automation.updateLastModified", "更新最后修改时间", "写入 frontmatter");
  }

  /** B2：账本分类规则 textarea + 默认分类 + 默认账户 + 预算币种（`ledger.*` → `flags.lifeOs`）。 */
  private renderLedger(group: HTMLElement): void {
    const ledger = this.host.settings.ledger;
    const rulesSetting = new Setting(group)
      .setName(t("core.settings.dac93dd9"))
      .setDesc(t("core.settings.99a954a6"));
    rulesSetting.settingEl.dataset.setting = "ledger.rules";
    const statusEl = rulesSetting.settingEl.createDiv({ cls: "sl-settings-status" });
    rulesSetting.addTextArea((area) => {
      area.setValue(serializeLedgerRules(ledger.rules, ledger.amountRanges));
      area.inputEl.setAttribute("aria-label", t("core.settings.dac93dd9"));
      area.setDisabled(this.host.readOnly);
      area.inputEl.rows = 6;
      area.onChange(async (raw) => {
        if (this.host.readOnly) {
          return;
        }
        const parsed = parseLedgerRulesText(raw);
        if (parsed.issues.length > 0) {
          statusEl.setText(t("core.settings.e369ecda", { v0: parsed.issues.length }));
          statusEl.addClass("sl-settings-error");
          return;
        }
        statusEl.setText("");
        statusEl.removeClass("sl-settings-error");
        ledger.rules = parsed.rules;
        ledger.amountRanges = parsed.amountRanges;
        await this.host.saveSettings();
      });
      this.ledgerRulesEl = area.inputEl;
    });

    this.addText(
      group,
      "ledger.defaultCategory",
      t("core.settings.37461d38"),
      t("core.settings.774c5f0f"),
      32,
    );

    const accountsSetting = new Setting(group)
      .setName(t("core.settings.a8f02ce4"))
      .setDesc(t("core.settings.e4c1fe68"));
    accountsSetting.settingEl.dataset.setting = "ledger.accounts";
    accountsSetting.addText((text) => {
      text.setValue(ledger.accounts.join(", "));
      text.inputEl.setAttribute("aria-label", t("core.settings.a8f02ce4"));
      text.setDisabled(this.host.readOnly);
      text.onChange(async (raw) => {
        if (this.host.readOnly) {
          return;
        }
        this.host.settings.ledger.accounts = raw
          .split(/[,，]/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0 && item.length <= 64);
        await this.host.saveSettings();
      });
      this.ledgerAccountsEl = text.inputEl;
    });

    this.addDropdown(
      group,
      "ledger.budgetCurrency",
      t("core.settings.ffcc2715"),
      t("core.settings.6667624b"),
      { CNY: "CNY", USD: "USD", EUR: "EUR" },
    );
  }

  private renderPrivacy(group: HTMLElement): void {
    this.addToggle(group, "privacy.networkEnabled", "允许联网", "总开关；关闭时 Oura 强制关闭");
    this.addOuraToggle(group);
    // B4：天气城市（`""` = 不取天气、0 请求；设置页允许清空并立即落盘）。
    this.addText(
      group,
      "privacy.weatherCity",
      t("core.settings.5c1d9a34"),
      t("core.settings.9b2f7e10"),
      64,
      { allowEmpty: true, placeholder: t("core.settings.3a7d2c68") },
    );
  }

  /**
   * P-65 · 「Oura 健康数据」不是普通布尔：开启必须经 `enableOuraDirect({confirm:true})`
   * （总开关打开时先弹二次确认 Modal；总开关关闭时走同一入口的 `OURA-NET-OFF` 分支）。
   * 拒绝/失败保持 `false`，并提示原因；成功才落盘 + 追加 ADR-17。
   */
  private addOuraToggle(group: HTMLElement): void {
    const setting = new Setting(group)
      .setName(t("core.settings.c6c41d5b"))
      .setDesc(t("core.settings.db4cf460"));
    setting.settingEl.dataset.setting = "privacy.ouraEnabled";
    setting.addToggle((toggle) => {
      toggle.setValue(this.host.settings.privacy.ouraEnabled === true);
      toggle.setDisabled(this.host.readOnly);
      toggleInputEl(toggle).setAttribute("aria-label", t("core.settings.c6c41d5b"));
      toggle.onChange(async (value) => {
        if (this.host.readOnly) {
          toggle.setValue(false);
          return;
        }
        const guard = this.host.ouraGuard;
        if (guard === undefined) {
          toggle.setValue(false);
          new Notice(t("core.settings.dcd2919c"));
          return;
        }
        if (!value) {
          const closed = disableOuraDirect(this.host.settings.privacy);
          await this.host.saveSettings();
          new Notice(`Sunlight: ${closed.message}`);
          this.syncValues();
          return;
        }
        const networkOn = this.host.settings.privacy.networkEnabled === true;
        // 总开关关闭时不弹确认（开了也无效），但照样走 enableOuraDirect({confirm:true}) 的
        // OURA-NET-OFF 分支 —— 设置页就是 A4 的产品取证路径。
        const confirmed = networkOn ? await this.confirmOuraDirect() : false;
        const confirm = networkOn ? confirmed : true;
        const result = await enableOuraDirect({
          settings: this.host.settings.privacy,
          guard,
          confirm,
          probe: false,
        });
        if (!result.ok) {
          this.host.settings.privacy.ouraEnabled = false;
          await this.host.saveSettings();
          this.recordOuraDirectProbe(result, confirm, null);
          new Notice(`Sunlight: ${result.message}`, 9000);
          this.syncValues();
          return;
        }
        await this.host.saveSettings();
        let decisionPath: string | null = null;
        if (result.decision !== undefined && this.host.recordOuraDecision !== undefined) {
          decisionPath = await this.host.recordOuraDecision(result.decision);
        }
        this.recordOuraDirectProbe(result, confirm, decisionPath);
        new Notice(
          decisionPath === null
            ? "Sunlight: Oura 直连已开启（ADR-17 记录待写）"
            : `Sunlight: Oura 直连已开启；ADR-17 已追加到 ${decisionPath}`,
          9000,
        );
        this.syncValues();
      });
      this.controls.set("privacy.ouraEnabled", { el: toggleInputEl(toggle), kind: "boolean" });
    });
  }

  /** 二次确认 Modal（确认=true；取消/ESC/关闭=false）。 */
  private confirmOuraDirect(): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
      };
      const modal = new Modal(this.app);
      modal.onOpen = () => {
        modal.titleEl.setText(t("core.settings.4fc7d2f6"));
        applyModalA11y(modal);
        modal.contentEl.createEl("p", { text: OURA_CONFIRM_TEXT });
        const row = modal.contentEl.createDiv({ cls: "modal-button-container" });
        const cancel = row.createEl("button", { text: t("core.settings.4d0b4688") });
        cancel.addEventListener("click", () => {
          done(false);
          modal.close();
        });
        const confirm = row.createEl("button", { text: t("core.settings.263d4ff4"), cls: "mod-warning" });
        confirm.setAttr("data-role", "oura-confirm");
        confirm.addEventListener("click", () => {
          done(true);
          modal.close();
        });
      };
      modal.onClose = () => {
        done(false);
      };
      modal.open();
    });
  }

  /** 证据探针（只读）：A4 读它证明「设置页开关 → enableOuraDirect」这条生产路径真的走了。 */
  private recordOuraDirectProbe(
    result: OuraDirectResult,
    confirm: boolean,
    decisionPath: string | null,
  ): void {
    (window as unknown as Record<string, unknown>).__SL_OURA_DIRECT__ = {
      via: "settings-toggle",
      at: new Date().toISOString(),
      confirm,
      code: result.code ?? (result.ok ? "OK" : "UNKNOWN"),
      ok: result.ok,
      requested: result.requested,
      settings_unchanged: result.settings_unchanged,
      message: result.message,
      networkEnabled: this.host.settings.privacy.networkEnabled,
      ouraEnabled: this.host.settings.privacy.ouraEnabled,
      decision_id: result.decision?.id ?? null,
      decision_path: decisionPath,
      direct_status: ouraDirectStatus(this.host.settings.privacy),
    };
  }

  // ---------------------------------------------------------------------------
  // T34 · 自定义字段管理（偏好文件为真相源；不写任务笔记）
  // ---------------------------------------------------------------------------

  private customFieldErrorMessage(code: string, fallback: string): string {
    const key = `core.settings.customFields.error.${code}`;
    const resolved = t(key);
    return resolved === key ? fallback : resolved;
  }

  private async loadPreferencesForCustomFields(): Promise<void> {
    const adapter = this.host.prefs;
    if (adapter === undefined || this.preferencesLoading) {
      return;
    }
    this.preferencesLoading = true;
    this.rerenderPreferencesRecovery();
    try {
      const loaded = await adapter.load();
      this.preferences = loaded.prefs;
      this.preferencesReadOnly = loaded.readOnly;
      this.preferencesStatus = loaded.status;
      this.preferencesIssues = loaded.issues;
      this.preferencesActionError = null;
      try {
        this.preferencesRecoveryExists = (await adapter.readRecovery()) !== null;
      } catch {
        this.preferencesRecoveryExists = false;
      }
      this.customFieldError = loaded.readOnly
        ? this.customFieldErrorMessage(
            "PREFERENCE_READ_ONLY",
            "偏好文件只读：当前版本/结构不受支持，无法修改自定义字段",
          )
        : null;
    } catch (error) {
      this.preferences = null;
      this.preferencesStatus = null;
      this.preferencesIssues = [];
      this.preferencesRecoveryExists = false;
      this.preferencesActionError = error instanceof Error ? error.message : String(error);
      this.customFieldError = this.customFieldErrorMessage(
        "PREFERENCE_UNAVAILABLE",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.preferencesLoading = false;
      this.rerenderCustomFields();
      this.rerenderPreferencesRecovery();
    }
  }

  private rerenderPreferencesRecovery(): void {
    const hostEl = this.preferencesRecoveryHostEl;
    if (hostEl === null || !hostEl.isConnected) {
      return;
    }
    hostEl.empty();
    this.renderPreferencesRecovery(hostEl);
  }

  private renderPreferencesRecovery(hostEl: HTMLElement): void {
    new Setting(hostEl).setName(t("core.settings.recovery.title")).setHeading();
    hostEl.createEl("p", {
      cls: "sl-settings-hint",
      text: t("core.settings.recovery.desc"),
    });
    const adapter = this.host.prefs;
    if (adapter === undefined) {
      hostEl.createEl("p", {
        cls: "sl-settings-hint",
        text: t("core.settings.recovery.unavailable"),
      });
      return;
    }
    if (this.preferences === null) {
      hostEl.createEl("p", {
        cls: "sl-settings-hint",
        text: this.preferencesLoading
          ? t("core.settings.recovery.loading")
          : t("core.settings.recovery.unavailable"),
      });
      if (this.preferencesActionError !== null) {
        const errorEl = hostEl.createDiv({ cls: "sl-settings-error", attr: { role: "alert" } });
        errorEl.setText(this.preferencesActionError);
      }
      return;
    }
    const status = this.preferencesStatus ?? "ok";
    const statusEl = hostEl.createDiv({
      cls: "sl-settings-recovery-status",
      attr: { "data-pref-status": status },
    });
    statusEl.createSpan({ text: t(`core.settings.recovery.status.${status}`) });
    if (this.preferencesReadOnly) {
      const readOnlyEl = hostEl.createDiv({ cls: "sl-settings-error", attr: { role: "alert" } });
      readOnlyEl.setText(t("core.settings.recovery.readOnly"));
    }
    if (this.preferencesIssues.length > 0) {
      hostEl.createDiv({
        cls: "sl-settings-hint",
        text: t("core.settings.recovery.issues", { v0: String(this.preferencesIssues.length) }),
      });
    }
    hostEl.createDiv({
      cls: "sl-settings-hint",
      text: this.preferencesRecoveryExists
        ? t("core.settings.recovery.recovery.exists")
        : t("core.settings.recovery.recovery.missing"),
    });
    if (this.preferencesActionError !== null) {
      const errorEl = hostEl.createDiv({ cls: "sl-settings-error", attr: { role: "alert" } });
      errorEl.setText(this.preferencesActionError);
    }
    const actions = hostEl.createDiv({ cls: "sl-settings-recovery-actions" });
    const resetButton = actions.createEl("button", {
      text: t("core.settings.recovery.reset"),
      attr: { type: "button", "data-pref-action": "reset" },
    });
    resetButton.disabled = this.host.readOnly || this.preferencesActionBusy;
    resetButton.addEventListener("click", () => this.openPreferenceConfirm("reset"));
    const restoreButton = actions.createEl("button", {
      text: t("core.settings.recovery.restore"),
      attr: { type: "button", "data-pref-action": "restore" },
    });
    restoreButton.disabled =
      this.host.readOnly ||
      this.preferencesActionBusy ||
      this.preferencesReadOnly ||
      !this.preferencesRecoveryExists;
    restoreButton.addEventListener("click", () => this.openPreferenceConfirm("restore"));
  }

  private openPreferenceConfirm(kind: "reset" | "restore"): void {
    const prefix = kind === "reset" ? "reset" : "restore";
    new PreferencesConfirmModal(this.app, {
      title: t(`core.settings.recovery.${prefix}.title`),
      lines: [
        t(`core.settings.recovery.${prefix}.scope`),
        t(`core.settings.recovery.${prefix}.safety`),
      ],
      confirmLabel: t(`core.settings.recovery.${prefix}.confirm`),
      cancelLabel: t("core.settings.recovery.cancel"),
      onConfirm: () => this.applyPreferenceAction(kind),
    }).open();
  }

  private preferenceErrorMessage(code: string, fallback: string): string {
    const key = `core.settings.recovery.error.${code}`;
    const resolved = t(key);
    return resolved === key ? fallback : resolved;
  }

  private async applyPreferenceAction(kind: "reset" | "restore"): Promise<void> {
    const adapter = this.host.prefs;
    if (adapter === undefined) {
      return;
    }
    this.preferencesActionBusy = true;
    this.preferencesActionError = null;
    this.rerenderPreferencesRecovery();
    try {
      let next: SunlightPreferences;
      let issues: readonly PreferenceIssue[] = [];
      if (kind === "reset") {
        const result = await adapter.reset({ confirm: true });
        next = result.prefs;
        this.customFieldError = null;
        this.customFieldEditing = null;
        this.customFieldDeleteKey = null;
      } else {
        const result = await adapter.restoreRecovery();
        next = result.prefs;
        issues = result.issues;
        this.customFieldError = null;
      }
      this.preferences = next;
      this.preferencesReadOnly = false;
      this.preferencesStatus = issues.length > 0 ? "migrated" : "ok";
      this.preferencesIssues = issues;
      try {
        this.preferencesRecoveryExists = (await adapter.readRecovery()) !== null;
      } catch {
        this.preferencesRecoveryExists = false;
      }
      this.host.app.workspace.trigger("sunlight:preferences-changed");
      new Notice(
        t(kind === "reset" ? "core.settings.recovery.reset.done" : "core.settings.recovery.restore.done"),
      );
      this.rerenderCustomFields();
    } catch (error) {
      const code = error instanceof PreferenceError ? error.code : "PREFERENCE_ACTION";
      this.preferencesActionError = this.preferenceErrorMessage(
        code,
        error instanceof Error ? error.message : String(error),
      );
      new Notice(this.preferencesActionError);
    } finally {
      this.preferencesActionBusy = false;
      this.rerenderPreferencesRecovery();
    }
  }

  private rerenderCustomFields(): void {
    const hostEl = this.customFieldsHostEl;
    if (hostEl === null || !hostEl.isConnected) {
      return;
    }
    hostEl.empty();
    this.renderCustomFields(hostEl);
  }

  private renderCustomFields(hostEl: HTMLElement): void {
    new Setting(hostEl).setName(t("core.settings.customFields.title")).setHeading();
    hostEl.createEl("p", {
      cls: "sl-settings-hint",
      text: t("core.settings.customFields.desc"),
    });
    const adapter = this.host.prefs;
    if (adapter === undefined) {
      hostEl.createEl("p", {
        cls: "sl-settings-hint",
        text: t("core.settings.customFields.unavailable"),
      });
      return;
    }
    if (this.preferences === null) {
      hostEl.createEl("p", {
        cls: "sl-settings-hint",
        text: this.preferencesLoading
          ? t("core.settings.customFields.loading")
          : t("core.settings.customFields.unavailable"),
      });
      return;
    }
    const readOnly = this.host.readOnly || this.preferencesReadOnly;
    const fields = this.preferences.customFields;
    if (fields.length === 0) {
      hostEl.createEl("p", {
        cls: "sl-settings-hint",
        text: t("core.settings.customFields.empty"),
      });
    } else {
      const list = hostEl.createDiv({ cls: "sl-custom-field-list" });
      for (const field of fields) {
        this.renderCustomFieldRow(list, field, readOnly);
      }
    }
    if (this.customFieldError !== null) {
      const errorEl = hostEl.createDiv({ cls: "sl-settings-error", attr: { role: "alert" } });
      errorEl.setText(this.customFieldError);
    }
    if (this.customFieldEditing !== null) {
      this.renderCustomFieldForm(hostEl, readOnly);
    } else if (!readOnly) {
      const addButton = hostEl.createEl("button", {
        cls: "sl-custom-field-add",
        text: t("core.settings.customFields.add"),
        attr: { type: "button", "data-cf-action": "add" },
      });
      addButton.addEventListener("click", () => {
        this.customFieldEditing = { mode: "add" };
        this.customFieldDraft = { key: "", label: "", type: "string", description: "" };
        this.customFieldError = null;
        this.rerenderCustomFields();
      });
    }
  }

  private renderCustomFieldRow(list: HTMLElement, field: CustomFieldPreference, readOnly: boolean): void {
    const row = list.createDiv({ cls: "sl-custom-field-row" });
    row.dataset.customField = field.key;
    const info = row.createDiv({ cls: "sl-custom-field-info" });
    info.createEl("strong", { text: field.label });
    info.createEl("code", { cls: "sl-custom-field-key", text: field.key });
    info.createSpan({
      cls: "sl-custom-field-type",
      text: t(`core.settings.customFields.type.${field.type}`),
    });
    if (field.description !== undefined && field.description.length > 0) {
      info.createDiv({ cls: "sl-custom-field-desc", text: field.description });
    }
    const actions = row.createDiv({ cls: "sl-custom-field-actions" });
    const editButton = actions.createEl("button", {
      text: t("core.settings.customFields.edit"),
      attr: { type: "button", "data-cf-action": "edit", "data-cf-key": field.key },
    });
    editButton.disabled = readOnly;
    editButton.addEventListener("click", () => {
      if (readOnly) {
        return;
      }
      this.customFieldEditing = { mode: "edit", key: field.key };
      this.customFieldDraft = {
        key: field.key,
        label: field.label,
        type: field.type,
        description: field.description ?? "",
      };
      this.customFieldDeleteKey = null;
      this.customFieldError = null;
      this.rerenderCustomFields();
    });
    const deleteButton = actions.createEl("button", {
      text: t("core.settings.customFields.delete"),
      attr: { type: "button", "data-cf-action": "delete", "data-cf-key": field.key },
    });
    deleteButton.disabled = readOnly;
    deleteButton.addEventListener("click", () => {
      if (readOnly) {
        return;
      }
      this.customFieldDeleteKey = field.key;
      this.customFieldError = null;
      this.rerenderCustomFields();
    });
    if (this.customFieldDeleteKey === field.key && !readOnly) {
      const confirm = row.createDiv({ cls: "sl-custom-field-confirm" });
      confirm.createSpan({ text: t("core.settings.customFields.confirm-body") });
      const confirmButton = confirm.createEl("button", {
        cls: "mod-warning",
        text: t("core.settings.customFields.confirm-delete"),
        attr: { type: "button", "data-cf-action": "confirm-delete", "data-cf-key": field.key },
      });
      confirmButton.addEventListener("click", () => {
        void this.mutateCustomFields((prefs) => removeCustomField(prefs, field.key));
      });
      const cancelButton = confirm.createEl("button", {
        text: t("core.settings.customFields.cancel"),
        attr: { type: "button", "data-cf-action": "cancel-delete" },
      });
      cancelButton.addEventListener("click", () => {
        this.customFieldDeleteKey = null;
        this.rerenderCustomFields();
      });
    }
  }

  private renderCustomFieldForm(hostEl: HTMLElement, readOnly: boolean): void {
    const editing = this.customFieldEditing;
    if (editing === null) {
      return;
    }
    const form = hostEl.createDiv({ cls: "sl-custom-field-form" });
    const draft = this.customFieldDraft;
    const fieldRow = (labelKey: string): HTMLDivElement => {
      const wrap = form.createDiv({ cls: "sl-custom-field-form-row" });
      wrap.createEl("label", { text: t(labelKey) });
      return wrap;
    };

    const keyRow = fieldRow("core.settings.customFields.key");
    const keyInput = keyRow.createEl("input", {
      attr: {
        type: "text",
        "data-cf-input": "key",
        "aria-label": t("core.settings.customFields.key"),
        placeholder: t("core.settings.customFields.key-placeholder"),
      },
    });
    keyInput.value = draft.key;
    keyInput.disabled = readOnly || editing.mode === "edit";
    keyInput.addEventListener("input", () => {
      this.customFieldDraft = { ...this.customFieldDraft, key: keyInput.value };
    });

    const labelRow = fieldRow("core.settings.customFields.label");
    const labelInput = labelRow.createEl("input", {
      attr: {
        type: "text",
        "data-cf-input": "label",
        "aria-label": t("core.settings.customFields.label"),
      },
    });
    labelInput.value = draft.label;
    labelInput.disabled = readOnly;
    labelInput.addEventListener("input", () => {
      this.customFieldDraft = { ...this.customFieldDraft, label: labelInput.value };
    });

    const typeRow = fieldRow("core.settings.customFields.type");
    const typeSelect = typeRow.createEl("select", {
      attr: {
        "data-cf-input": "type",
        "aria-label": t("core.settings.customFields.type"),
      },
    });
    for (const type of FIELD_TYPE_VALUES) {
      const option = typeSelect.createEl("option", {
        text: t(`core.settings.customFields.type.${type}`),
        value: type,
      });
      option.value = type;
    }
    typeSelect.value = draft.type;
    typeSelect.disabled = readOnly;
    typeSelect.addEventListener("change", () => {
      this.customFieldDraft = { ...this.customFieldDraft, type: typeSelect.value as FieldType };
    });

    const descriptionRow = fieldRow("core.settings.customFields.description");
    const descriptionInput = descriptionRow.createEl("input", {
      attr: {
        type: "text",
        "data-cf-input": "description",
        "aria-label": t("core.settings.customFields.description"),
      },
    });
    descriptionInput.value = draft.description;
    descriptionInput.disabled = readOnly;
    descriptionInput.addEventListener("input", () => {
      this.customFieldDraft = { ...this.customFieldDraft, description: descriptionInput.value };
    });

    const buttons = form.createDiv({ cls: "sl-custom-field-form-actions" });
    const saveButton = buttons.createEl("button", {
      cls: "mod-cta",
      text: t("core.settings.customFields.save"),
      attr: { type: "button", "data-cf-action": "save" },
    });
    saveButton.disabled = readOnly;
    saveButton.addEventListener("click", () => {
      if (readOnly) {
        return;
      }
      const currentDraft = this.customFieldDraft;
      const editingState = this.customFieldEditing;
      const action = (prefs: SunlightPreferences): CustomFieldResult =>
        editingState !== null && editingState.mode === "edit"
          ? updateCustomField(prefs, editingState.key, currentDraft)
          : addCustomField(prefs, currentDraft);
      void this.mutateCustomFields(action);
    });
    const cancelButton = buttons.createEl("button", {
      text: t("core.settings.customFields.cancel"),
      attr: { type: "button", "data-cf-action": "cancel" },
    });
    cancelButton.addEventListener("click", () => {
      this.customFieldEditing = null;
      this.customFieldError = null;
      this.rerenderCustomFields();
    });
  }

  private async mutateCustomFields(
    action: (prefs: SunlightPreferences) => CustomFieldResult,
  ): Promise<void> {
    const adapter = this.host.prefs;
    const base = this.preferences;
    if (adapter === undefined || base === null || this.host.readOnly || this.preferencesReadOnly) {
      return;
    }
    const check = action(base);
    if (!check.ok) {
      this.customFieldError = this.customFieldErrorMessage(check.code, check.message);
      this.rerenderCustomFields();
      return;
    }
    const failures: Array<{ code: string; message: string }> = [];
    try {
      const next = await adapter.update((current) => {
        const applied = action(current);
        if (!applied.ok) {
          failures.push({ code: applied.code, message: applied.message });
          return current;
        }
        return applied.preferences;
      });
      this.preferences = next;
      if (failures.length > 0) {
        const first = failures[0];
        this.customFieldError = this.customFieldErrorMessage(first.code, first.message);
      } else {
        this.customFieldError = null;
        this.customFieldEditing = null;
        this.customFieldDeleteKey = null;
        this.host.app.workspace.trigger("sunlight:preferences-changed");
      }
    } catch (error) {
      this.customFieldError = this.customFieldErrorMessage(
        "PREFERENCE_WRITE",
        error instanceof Error ? error.message : String(error),
      );
    }
    this.rerenderCustomFields();
  }

  private addNumber(group: HTMLElement, key: string, name: string, desc: string, min: number, max: number): void {
    const setting = new Setting(group).setName(name).setDesc(desc);
    setting.settingEl.dataset.setting = key;
    setting.addText((text) => {
      text.inputEl.type = "number";
      text.inputEl.min = String(min);
      text.inputEl.max = String(max);
      text.inputEl.step = "1";
      text.setValue(String(this.readNumber(key)));
      text.inputEl.setAttribute("aria-label", name);
      text.setDisabled(this.host.readOnly);
      text.onChange(async (raw) => {
        const value = Number.parseInt(raw, 10);
        if (!Number.isInteger(value) || value < min || value > max) {
          return;
        }
        this.writePath(key, value);
        await this.host.saveSettings();
      });
      this.controls.set(key, { el: text.inputEl, kind: "number" });
    });
  }

  private addText(
    group: HTMLElement,
    key: string,
    name: string,
    desc: string,
    maxLength: number,
    options: { allowEmpty?: boolean; placeholder?: string } = {},
  ): void {
    const setting = new Setting(group).setName(name).setDesc(desc);
    setting.settingEl.dataset.setting = key;
    setting.addText((text) => {
      text.setValue(this.readText(key));
      text.setDisabled(this.host.readOnly);
      text.inputEl.setAttribute("aria-label", name);
      if (options.placeholder !== undefined) {
        text.inputEl.placeholder = options.placeholder;
      }
      text.onChange(async (raw) => {
        const value = raw.trim();
        if ((options.allowEmpty !== true && value.length === 0) || value.length > maxLength) {
          return;
        }
        this.writePath(key, value);
        await this.host.saveSettings();
      });
      this.controls.set(key, { el: text.inputEl, kind: "text" });
    });
  }

  private addDropdown(
    group: HTMLElement,
    key: string,
    name: string,
    desc: string,
    options: Record<string, string>,
  ): void {
    const setting = new Setting(group).setName(name).setDesc(desc);
    setting.settingEl.dataset.setting = key;
    setting.addDropdown((dropdown) => {
      dropdown.addOptions(options);
      dropdown.setValue(this.readText(key));
      dropdown.setDisabled(this.host.readOnly);
      dropdown.selectEl.setAttribute("aria-label", name);
      dropdown.onChange(async (value) => {
        this.writePath(key, value);
        await this.host.saveSettings();
      });
      this.controls.set(key, { el: dropdown.selectEl, kind: "select" });
    });
  }

  private addToggle(group: HTMLElement, key: string, name: string, desc: string): void {
    const setting = new Setting(group).setName(name).setDesc(desc);
    setting.settingEl.dataset.setting = key;
    setting.addToggle((toggle) => {
      toggle.setValue(this.readBoolean(key));
      toggle.setDisabled(this.host.readOnly);
      toggleInputEl(toggle).setAttribute("aria-label", name);
      toggle.onChange(async (value) => {
        this.writePath(key, value);
        if (key === "privacy.networkEnabled" && !value) {
          this.host.settings.privacy.ouraEnabled = false;
        }
        await this.host.saveSettings();
        this.syncValues();
      });
      this.controls.set(key, { el: toggleInputEl(toggle), kind: "boolean" });
    });
  }

  private syncValues(): void {
    for (const [key, tracked] of this.controls) {
      if (tracked.kind === "select") {
        (tracked.el as HTMLSelectElement).value = this.readText(key);
      } else if (tracked.kind === "boolean") {
        (tracked.el as HTMLInputElement).checked = this.readBoolean(key);
      } else if (tracked.kind === "number") {
        (tracked.el as HTMLInputElement).value = String(this.readNumber(key));
      } else {
        (tracked.el as HTMLInputElement).value = this.readText(key);
      }
    }
    if (this.ledgerRulesEl !== null) {
      this.ledgerRulesEl.value = serializeLedgerRules(
        this.host.settings.ledger.rules,
        this.host.settings.ledger.amountRanges,
      );
    }
    if (this.ledgerAccountsEl !== null) {
      this.ledgerAccountsEl.value = this.host.settings.ledger.accounts.join(", ");
    }
  }

  private readNumber(key: string): number {
    return Number(this.readPath(key));
  }

  private readBoolean(key: string): boolean {
    return this.readPath(key) === true;
  }

  private readText(key: string): string {
    return stringifyUnknown(this.readPath(key) ?? "");
  }

  private readPath(key: string): unknown {
    let cursor: unknown = this.host.settings;
    for (const part of key.split(".")) {
      if (typeof cursor !== "object" || cursor === null) {
        return undefined;
      }
      cursor = (cursor as Record<string, unknown>)[part];
    }
    return cursor;
  }

  private writePath(key: string, value: unknown): void {
    const parts = key.split(".");
    let cursor: Record<string, unknown> = this.host.settings as unknown as Record<string, unknown>;
    for (const part of parts.slice(0, -1)) {
      cursor = cursor[part] as Record<string, unknown>;
    }
    cursor[parts[parts.length - 1]] = value;
  }
}
