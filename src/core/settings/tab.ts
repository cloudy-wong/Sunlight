// Sunlight · 设置页（C-03 §6 映射 + 卡 P-09 动作 6）
// 硬规则：14 个 flag 各渲染一行开关（false 也渲染，可点开）；data-flag 只在开启时写，
// 关闭行写 data-flag-off。这样默认 14 行、[data-flag] 计数=开启数，A3 的 tasks=false 时计数仍为 0。
// 外部变更只重建受影响的 flag 分组；纯值变更走 syncValues()，不重建 DOM、不抢焦点。
import { PluginSettingTab, Setting, type Plugin } from "obsidian";
import { DOMAIN_FLAGS, type DomainFlag, type SunlightSettings } from "./schema";
import { docsEnabled, renderDocsSettings } from "../../features/docs/doc-schema";

export interface SunlightSettingsHost extends Plugin {
  settings: SunlightSettings;
  readOnly: boolean;
  saveSettings(): Promise<void>;
}

const FLAG_LABELS: Record<DomainFlag, string> = {
  tasks: "任务",
  basesQuery: "Bases 查询",
  capture: "知识采集",
  journal: "日记",
  projects: "项目",
  automation: "自动化",
  library: "资料库",
  research: "研究",
  docs: "文档",
  lifeOs: "生活 OS",
  crm: "CRM",
  webclip: "网页剪藏",
  pdfAnnot: "PDF 批注",
  canvasRoom: "Canvas 房间",
};

/** 只有这四段有可编辑设置项；其余 flag 只呈现开关行（docs 段由 renderDocsSettings 渲染）。 */
const FLAG_SECTIONS: Partial<Record<DomainFlag, "capture" | "tasks" | "automation" | "docs">> = {
  capture: "capture",
  tasks: "tasks",
  automation: "automation",
  docs: "docs",
};

type SectionKey = "flags" | "capture" | "tasks" | "automation" | "privacy" | "docs";
type ControlKind = "number" | "text" | "boolean" | "select";

interface TrackedControl {
  el: HTMLElement;
  kind: ControlKind;
}

const SECTION_TITLES: Record<SectionKey, string> = {
  flags: "功能开关",
  capture: "知识采集",
  tasks: "任务",
  automation: "自动化",
  privacy: "隐私",
  docs: "文档",
};

export class SunlightSettingTab extends PluginSettingTab {
  private readonly host: SunlightSettingsHost;
  private readonly groupEls = new Map<SectionKey, HTMLElement>();
  private readonly controls = new Map<string, TrackedControl>();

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
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("sunlight-settings");
    containerEl.createEl("h2", { text: "Sunlight 设置" });

    if (this.host.readOnly) {
      const notice = containerEl.createDiv({ cls: "sl-settings-notice" });
      notice.createEl("strong", { text: "SL-SET-002" });
      notice.createSpan({ text: " data.json 的 schemaVersion 高于当前插件，已只读运行，写设置操作被禁用。" });
    }

    for (const key of ["flags", "capture", "tasks", "automation", "privacy", "docs"] as SectionKey[]) {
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
    } else if (key !== "privacy" && key !== "flags" && !this.host.settings.flags[key]) {
      return;
    }
    this.renderSection(key, group);
  }

  private renderSection(key: SectionKey, group: HTMLElement): void {
    group.createEl("h3", { text: SECTION_TITLES[key] });
    if (key === "flags") {
      this.renderFlags(group);
    } else if (key === "capture") {
      this.renderCapture(group);
    } else if (key === "tasks") {
      this.renderTasks(group);
    } else if (key === "automation") {
      this.renderAutomation(group);
    } else if (key === "docs") {
      renderDocsSettings(group, this.host.settings);
    } else {
      this.renderPrivacy(group);
    }
  }

  private renderFlags(group: HTMLElement): void {
    for (const flag of DOMAIN_FLAGS) {
      const enabled = this.host.settings.flags[flag] === true;
      const setting = new Setting(group).setName(FLAG_LABELS[flag]).setClass("sl-flag-row");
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
    const setting = new Setting(group).setName("文件夹模板").setDesc("键 = 以 / 结尾的文件夹；值 = 模板笔记路径（本卡只读）");
    setting.settingEl.dataset.setting = "automation.folderTemplates";
    setting.settingEl.createSpan({
      cls: "sl-settings-value",
      text: `${Object.keys(this.host.settings.automation.folderTemplates).length} 项`,
    });
    this.addToggle(group, "automation.formatOnSave", "保存时格式化", "检测到 Linter 时默认关闭");
    this.addToggle(group, "automation.updateLastModified", "更新最后修改时间", "写入 frontmatter");
  }

  private renderPrivacy(group: HTMLElement): void {
    this.addToggle(group, "privacy.networkEnabled", "允许联网", "总开关；关闭时 Oura 强制关闭");
    this.addToggle(group, "privacy.ouraEnabled", "Oura 健康数据", "networkEnabled=false 时写 true 无效");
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

  private addText(group: HTMLElement, key: string, name: string, desc: string, maxLength: number): void {
    const setting = new Setting(group).setName(name).setDesc(desc);
    setting.settingEl.dataset.setting = key;
    setting.addText((text) => {
      text.setValue(this.readText(key));
      text.setDisabled(this.host.readOnly);
      text.onChange(async (raw) => {
        const value = raw.trim();
        if (value.length === 0 || value.length > maxLength) {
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
      this.controls.set(key, { el: toggle.toggleEl, kind: "boolean" });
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
