// Sunlight · 设置页（C-03 §6 映射 + 卡 P-09 动作 6）
// 硬规则：14 个 flag 各渲染一行开关（false 也渲染，可点开）；data-flag 只在开启时写，
// 关闭行写 data-flag-off。这样默认 14 行、[data-flag] 计数=开启数，A3 的 tasks=false 时计数仍为 0。
// 外部变更只重建受影响的 flag 分组；纯值变更走 syncValues()，不重建 DOM、不抢焦点。
import { Modal, Notice, PluginSettingTab, Setting, type Plugin } from "obsidian";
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

export class SunlightSettingTab extends PluginSettingTab {
  private readonly host: SunlightSettingsHost;
  private readonly groupEls = new Map<SectionKey, HTMLElement>();
  private readonly controls = new Map<string, TrackedControl>();
  /** B2：账本段两个“非标量”控件由 syncValues 单独同步（textarea / 逗号分隔账户）。 */
  private ledgerRulesEl: HTMLTextAreaElement | null = null;
  private ledgerAccountsEl: HTMLInputElement | null = null;

  constructor(host: SunlightSettingsHost) {
    super(host.app, host as unknown as Plugin);
    this.host = host;
  }

  override display(): void {
    // Obsidian 在 data.json 外部变更后会自己 renderTab→display；先记住焦点，渲染后还原，
    // 这样「正在编辑设置页时外部变更」不会把焦点丢到 body（P-09 边界表第 4 行）。
    const ownerDoc = this.containerEl.ownerDocument;
    const active = ownerDoc.activeElement as HTMLElement | null;
    const activeSetting = active?.closest?.("[data-setting]") as HTMLElement | null;
    const focusKey = activeSetting?.dataset.setting ?? null;
    let selection: [number, number] | null = null;
    if (active instanceof HTMLInputElement && active.type !== "number" && active.type !== "checkbox") {
      try {
        selection = [active.selectionStart ?? 0, active.selectionEnd ?? 0];
      } catch {
        selection = null;
      }
    }
    this.groupEls.clear();
    this.controls.clear();
    this.ledgerRulesEl = null;
    this.ledgerAccountsEl = null;
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("sunlight-settings");
    containerEl.createEl("h2", { text: t("core.settings.f3e4f52f") });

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

    if (focusKey !== null) {
      const control = containerEl.querySelector(
        `[data-setting="${focusKey}"] input, [data-setting="${focusKey}"] select`,
      );
      if (control instanceof HTMLElement) {
        control.focus();
        if (selection !== null && control instanceof HTMLInputElement) {
          try {
            control.setSelectionRange(selection[0], selection[1]);
          } catch {
            // 数字输入框不支持 selection，忽略。
          }
        }
      }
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
    group.createEl("h3", { text: t(SECTION_TITLES[key]) });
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
    (globalThis as Record<string, unknown>).__SL_OURA_DIRECT__ = {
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

  private addNumber(group: HTMLElement, key: string, name: string, desc: string, min: number, max: number): void {
    const setting = new Setting(group).setName(name).setDesc(desc);
    setting.settingEl.dataset.setting = key;
    setting.addText((text) => {
      text.inputEl.type = "number";
      text.inputEl.min = String(min);
      text.inputEl.max = String(max);
      text.inputEl.step = "1";
      text.setValue(String(this.readNumber(key)));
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
    return String(this.readPath(key) ?? "");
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
    cursor[parts[parts.length - 1] as string] = value;
  }
}
