/**
 * T25 · 状态/优先级管理模态：增删值、改标签/符号、调序、显示方式切换与重置。
 * 所有写操作只改偏好里的枚举配置（通过注入的 onSave）；删除/重置前显示影响说明并要求确认。
 */
import { Modal, type App } from "obsidian";
import { EnumCatalog, ENUM_SYMBOL_MODES, isEnumSymbolMode, type EnumSymbolMode } from "../../../core/enums";
import { resolveEnumSymbol } from "../../../core/enums/symbol";
import { applyModalA11y } from "../../../core/a11y/dialog";
import {
  addValue,
  adoptValue,
  moveValue,
  removeImpactText,
  removeValue,
  resetAll,
  resetImpactText,
  setDisplayMode,
  updateLabel,
  updateSymbol,
  type SymbolKey,
} from "./model";

const MODE_LABELS: Readonly<Record<EnumSymbolMode, string>> = {
  text: "文字",
  emoji: "Emoji",
  icon: "图标",
  custom: "自定义短符号",
};
const SYMBOL_KEYS: readonly SymbolKey[] = ["text", "emoji", "icon", "custom"];
const SYMBOL_LABELS: Readonly<Record<SymbolKey, string>> = {
  text: "文字",
  emoji: "Emoji",
  icon: "图标名",
  custom: "自定义",
};

export interface EnumManagerModalOptions {
  readonly catalog: EnumCatalog;
  readonly inUse: Readonly<Record<string, ReadonlyMap<string, number>>>;
  readonly onSave: (next: EnumCatalog) => Promise<void>;
}

interface PendingConfirm {
  readonly kind: "remove" | "reset";
  readonly enumId?: string;
  readonly value?: string;
  readonly text: string;
}

export class EnumManagerModal extends Modal {
  private current: EnumCatalog;
  private readonly options: EnumManagerModalOptions;
  private message = "";
  private error = "";
  private confirm: PendingConfirm | null = null;
  private addDrafts: Record<string, { value: string; label: string }> = {};

  constructor(app: App, options: EnumManagerModalOptions) {
    super(app);
    this.options = options;
    this.current = options.catalog;
  }

  override onOpen(): void {
    this.modalEl.addClass("sl-enum-modal");
    this.titleEl.setText("状态与优先级管理");
    applyModalA11y(this);
    this.render("mode");
  }

  private async commit(next: EnumCatalog, successMessage: string): Promise<void> {
    if (next === this.current) {
      return;
    }
    try {
      await this.options.onSave(next);
      this.current = next;
      this.message = successMessage;
      this.error = "";
      this.confirm = null;
      this.render();
    } catch (error) {
      this.error = `保存失败：${error instanceof Error ? error.message : String(error)}`;
      this.render();
    }
  }

  private render(focus?: "mode" | "confirm" | "new"): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("sl-enum-manager");

    if (this.message !== "") {
      root.createDiv({ cls: "sl-enum-message", attr: { role: "status", "aria-live": "polite" }, text: this.message });
    }
    if (this.error !== "") {
      root.createDiv({ cls: "sl-enum-error", attr: { role: "alert" }, text: this.error });
    }

    if (this.confirm !== null) {
      const box = root.createDiv({ cls: "sl-enum-confirm", attr: { role: "alertdialog", "aria-label": "确认操作" } });
      box.createDiv({ cls: "sl-enum-confirm-text", text: this.confirm.text });
      const actions = box.createDiv({ cls: "sl-enum-confirm-actions" });
      const ok = actions.createEl("button", {
        cls: "sl-enum-confirm-ok",
        text: this.confirm.kind === "remove" ? "确认删除" : "确认重置",
        attr: { type: "button" },
      });
      ok.addEventListener("click", () => {
        void this.confirmPending();
      });
      const cancel = actions.createEl("button", {
        cls: "sl-enum-confirm-cancel",
        text: "取消",
        attr: { type: "button" },
      });
      cancel.addEventListener("click", () => {
        this.confirm = null;
        this.render();
      });
      if (focus === "confirm") {
        ok.focus();
      }
      return;
    }

    const snapshot = this.current.snapshot();
    const firstSelect = { el: null as HTMLSelectElement | null };
    for (const def of snapshot.enums) {
      const section = root.createDiv({ cls: "sl-enum-section", attr: { "data-enum": def.id } });
      const head = section.createDiv({ cls: "sl-enum-section-head" });
      head.createEl("h3", { text: `${def.label}（${def.field}）` });
      const modeLabel = head.createEl("label", { cls: "sl-enum-mode-label", text: "显示方式" });
      const modeSelect = head.createEl("select", {
        cls: "sl-enum-mode",
        attr: { "aria-label": `${def.label}显示方式` },
      });
      for (const mode of ENUM_SYMBOL_MODES) {
        const opt = modeSelect.createEl("option", { text: MODE_LABELS[mode] });
        opt.value = mode;
      }
      modeSelect.value = isEnumSymbolMode(def.displayMode) ? def.displayMode : "text";
      modeLabel.setAttribute("for", `sl-enum-mode-${def.id}`);
      modeSelect.id = `sl-enum-mode-${def.id}`;
      if (firstSelect.el === null) firstSelect.el = modeSelect;
      modeSelect.addEventListener("change", () => {
        if (!isEnumSymbolMode(modeSelect.value)) return;
        const result = setDisplayMode(this.current, def.id, modeSelect.value);
        if (result.error !== null) {
          this.error = result.error;
          this.render();
          return;
        }
        void this.commit(result.catalog, `${def.label}显示方式已切换为「${MODE_LABELS[modeSelect.value]}」。`);
      });

      const list = section.createDiv({ cls: "sl-enum-values" });
      const values = def.values;
      values.forEach((value, index) => {
        const row = list.createDiv({ cls: "sl-enum-row", attr: { "data-enum": def.id, "data-value": value.value } });
        row.createSpan({ cls: "sl-enum-raw", text: value.value });
        const preview = row.createSpan({ cls: "sl-enum-preview", attr: { "aria-hidden": "true" } });
        const resolution = resolveEnumSymbol(def, value.value);
        preview.setText(resolution.kind === "icon" ? `[${resolution.iconId ?? ""}]` : resolution.content);
        preview.setAttribute("title", resolution.accessibleLabel);

        const up = row.createEl("button", {
          cls: "sl-enum-move-up",
          text: "↑",
          attr: { type: "button", "aria-label": `上移${def.label}值 ${value.value}` },
        });
        up.disabled = index === 0;
        up.addEventListener("click", () => {
          const result = moveValue(this.current, def.id, value.value, -1);
          if (result.error !== null) {
            this.error = result.error;
            this.render();
            return;
          }
          void this.commit(result.catalog, `已上移${def.label}值 ${value.value}。`);
        });
        const down = row.createEl("button", {
          cls: "sl-enum-move-down",
          text: "↓",
          attr: { type: "button", "aria-label": `下移${def.label}值 ${value.value}` },
        });
        down.disabled = index === values.length - 1;
        down.addEventListener("click", () => {
          const result = moveValue(this.current, def.id, value.value, 1);
          if (result.error !== null) {
            this.error = result.error;
            this.render();
            return;
          }
          void this.commit(result.catalog, `已下移${def.label}值 ${value.value}。`);
        });

        const labelInput = row.createEl("input", {
          cls: "sl-enum-label-input",
          attr: { type: "text", "aria-label": `${def.label} ${value.value} 标签`, value: value.label },
        });
        labelInput.value = value.label;
        labelInput.addEventListener("change", () => {
          const result = updateLabel(this.current, def.id, value.value, labelInput.value);
          if (result.error !== null) {
            this.error = result.error;
            this.render();
            return;
          }
          void this.commit(result.catalog, `已更新 ${value.value} 的标签。`);
        });

        for (const key of SYMBOL_KEYS) {
          const input = row.createEl("input", {
            cls: `sl-enum-symbol-input sl-enum-symbol-${key}`,
            attr: {
              type: "text",
              "aria-label": `${def.label} ${value.value} ${SYMBOL_LABELS[key]}符号`,
              placeholder: SYMBOL_LABELS[key],
              value: value.symbols?.[key] ?? "",
            },
          });
          input.value = value.symbols?.[key] ?? "";
          input.addEventListener("change", () => {
            const result = updateSymbol(this.current, def.id, value.value, key, input.value);
            if (result.error !== null) {
              this.error = result.error;
              this.render();
              return;
            }
            void this.commit(result.catalog, `已更新 ${value.value} 的${SYMBOL_LABELS[key]}符号。`);
          });
        }

        const del = row.createEl("button", {
          cls: "sl-enum-delete",
          text: "删除",
          attr: { type: "button", "aria-label": `删除${def.label}值 ${value.value}` },
        });
        del.addEventListener("click", () => {
          const count = this.options.inUse[def.field]?.get(value.value) ?? 0;
          this.confirm = {
            kind: "remove",
            enumId: def.id,
            value: value.value,
            text: removeImpactText(this.current, def.id, value.value, count),
          };
          this.render("confirm");
        });
      });

      // 数据中在用但未配置的值（可一键加入配置，原始值保留）
      const inUse = this.options.inUse[def.field] ?? new Map<string, number>();
      const unknown = Array.from(inUse.entries()).filter(([raw]) => this.current.getValue(def.id, raw) === undefined);
      if (unknown.length > 0) {
        const unknownBox = section.createDiv({ cls: "sl-enum-unknown" });
        unknownBox.createDiv({ cls: "sl-enum-unknown-title", text: "数据中在用但未配置的值（保留原值）" });
        for (const [raw, count] of unknown) {
          const row = unknownBox.createDiv({ cls: "sl-enum-unknown-row", attr: { "data-value": raw } });
          row.createSpan({ text: `${raw} · ${count} 个任务` });
          const adopt = row.createEl("button", {
            cls: "sl-enum-adopt",
            text: "加入配置",
            attr: { type: "button", "aria-label": `将${raw}加入${def.label}配置` },
          });
          adopt.addEventListener("click", () => {
            const result = adoptValue(this.current, def.id, raw);
            if (result.error !== null) {
              this.error = result.error;
              this.render();
              return;
            }
            void this.commit(result.catalog, `已将 ${raw} 加入${def.label}配置。`);
          });
        }
      }

      // 新增值
      const draft = this.addDrafts[def.id] ?? { value: "", label: "" };
      this.addDrafts[def.id] = draft;
      const addRow = section.createDiv({ cls: "sl-enum-add" });
      const newValue = addRow.createEl("input", {
        cls: "sl-enum-new-value",
        attr: { type: "text", "aria-label": `新${def.label}原始值`, placeholder: "原始值（英文/数字等）" },
      });
      newValue.value = draft.value;
      newValue.addEventListener("input", () => {
        draft.value = newValue.value;
      });
      const newLabel = addRow.createEl("input", {
        cls: "sl-enum-new-label",
        attr: { type: "text", "aria-label": `新${def.label}标签`, placeholder: "显示标签（可留空）" },
      });
      newLabel.value = draft.label;
      newLabel.addEventListener("input", () => {
        draft.label = newLabel.value;
      });
      const addButton = addRow.createEl("button", {
        cls: "sl-enum-add-button",
        text: `添加${def.label}值`,
        attr: { type: "button", "aria-label": `添加${def.label}值` },
      });
      addButton.addEventListener("click", () => {
        const result = addValue(this.current, def.id, { value: draft.value, label: draft.label });
        if (result.error !== null) {
          this.error = result.error;
          this.render();
          return;
        }
        const added = draft.value.trim();
        draft.value = "";
        draft.label = "";
        void this.commit(result.catalog, `已添加${def.label}值 ${added}。`);
      });
    }

    const footer = root.createDiv({ cls: "sl-enum-footer" });
    const reset = footer.createEl("button", {
      cls: "sl-enum-reset",
      text: "恢复默认配置",
      attr: { type: "button" },
    });
    reset.addEventListener("click", () => {
      this.confirm = { kind: "reset", text: resetImpactText(this.current, this.options.inUse) };
      this.render("confirm");
    });
    const close = footer.createEl("button", {
      cls: "sl-enum-close",
      text: "关闭",
      attr: { type: "button" },
    });
    close.addEventListener("click", () => this.close());
    footer.createSpan({
      cls: "sl-enum-footer-hint",
      text: "符号留空时自动回退为值标签；所有修改只影响显示/配置，不改写任务原始值。",
    });

    if (focus === "mode" && firstSelect.el !== null) {
      firstSelect.el.focus();
    } else if (focus === "new") {
      root.querySelector<HTMLInputElement>(".sl-enum-new-value")?.focus();
    }
  }

  private async confirmPending(): Promise<void> {
    const pending = this.confirm;
    if (pending === null) {
      return;
    }
    if (pending.kind === "remove" && pending.enumId !== undefined && pending.value !== undefined) {
      const result = removeValue(this.current, pending.enumId, pending.value);
      if (result.error !== null) {
        this.error = result.error;
        this.confirm = null;
        this.render();
        return;
      }
      await this.commit(result.catalog, `已从配置移除 ${pending.value}（任务原值保持不变）。`);
      return;
    }
    const result = resetAll(this.current);
    if (result.error !== null) {
      this.error = result.error;
      this.confirm = null;
      this.render();
      return;
    }
    await this.commit(result.catalog, "已恢复默认状态/优先级配置（任务原值保持不变）。");
  }
}
