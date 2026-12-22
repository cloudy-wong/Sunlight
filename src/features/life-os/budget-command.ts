/**
 * completeness B3 · 命令 `set-budget`（月预算）。
 *
 * Modal：月份（默认本地当前月）、分类（留空 = 该月总预算）、限额、币种
 * （默认 `settings.ledger.budgetCurrency`）。提交走 `setBudget()`；成功 Notice 带路径，
 * 失败 Notice 带错误码且 Modal 不关闭（用户可改）。
 *
 * 装配：仅 `main.ts` 的 `plan.lifeOs === true` 分支注册（C-03 §6：`ledger.*` → `flags.lifeOs`）。
 */
import { Modal, Notice, type App } from "obsidian";
import type { SunlightSettings } from "../../core/settings/schema";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";
import { localDate } from "../../core/time/dates";
import { setBudget, type BudgetHost, type BudgetInput } from "./budget";
import { LIFE_LIMITS, type LifeCurrency } from "./schema";

/** 命令面板里显示为「Sunlight: 设置月预算」。 */
export const SET_BUDGET_COMMAND_ID = "set-budget";

export interface BudgetCommandHost {
  app: App;
  settings: SunlightSettings;
  addCommand(command: { id: string; name: string; callback: () => void }): unknown;
}

const CURRENCIES: readonly LifeCurrency[] = LIFE_LIMITS.currencies;

/** `app.vault` → `BudgetHost`（生产路径；覆盖写走 `adapter.write`，新建走 `create`）。 */
export function appBudgetHost(app: App): BudgetHost {
  const vault = app.vault;
  return {
    vault: {
      getAbstractFileByPath: (path) => vault.getAbstractFileByPath(path),
      create: (path, data) => vault.create(path, data),
      createFolder: (path) => vault.createFolder(path),
      adapter: { write: (path, data) => vault.adapter.write(path, data) },
    },
  };
}

function addField(container: HTMLElement, label: string, field: string): HTMLElement {
  const wrap = container.createDiv({ cls: "sl-budget-field" });
  wrap.createEl("label", { cls: "sl-budget-label", text: label, attr: { for: `sl-budget-${field}` } });
  return wrap;
}

class SetBudgetModal extends Modal {
  constructor(
    app: App,
    private readonly settings: SunlightSettings,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(t("features.life-os.283ab6b8"));
    applyModalA11y(this);

    const monthWrap = addField(this.contentEl, t("features.life-os.51d80639"), "month");
    const monthInput = monthWrap.createEl("input", {
      attr: { id: "sl-budget-month", type: "month", "data-field": "month" },
    }) as HTMLInputElement;
    // `type=month` 的值就是 `YYYY-MM`（本地当前月）。
    monthInput.value = localDate(new Date()).slice(0, 7);

    const categoryWrap = addField(this.contentEl, t("features.life-os.435c5259"), "category");
    const categoryInput = categoryWrap.createEl("input", {
      attr: {
        id: "sl-budget-category",
        type: "text",
        "data-field": "category",
        placeholder: t("features.life-os.2ba58689"),
      },
    }) as HTMLInputElement;

    const limitWrap = addField(this.contentEl, t("features.life-os.9b8372c2"), "limit");
    const limitInput = limitWrap.createEl("input", {
      attr: { id: "sl-budget-limit", type: "number", step: "0.01", inputmode: "decimal", "data-field": "limit" },
    }) as HTMLInputElement;

    const currencyWrap = addField(this.contentEl, t("features.life-os.a81ab5e1"), "currency");
    const currencySelect = currencyWrap.createEl("select", {
      attr: { id: "sl-budget-currency", "data-field": "currency" },
    }) as HTMLSelectElement;
    for (const value of CURRENCIES) {
      currencySelect.createEl("option", { text: value, attr: { value } });
    }
    currencySelect.value = this.settings.ledger.budgetCurrency;

    const actions = this.contentEl.createDiv({ cls: "modal-button-container" });
    const save = actions.createEl("button", { text: t("features.life-os.fadf24db"), cls: "mod-cta" });
    const cancel = actions.createEl("button", { text: t("features.life-os.4d0b4688") });
    cancel.addEventListener("click", () => this.close());

    save.addEventListener("click", () => {
      const limitRaw = limitInput.value.trim();
      const input: BudgetInput = {
        month: monthInput.value.trim(),
        category: categoryInput.value.trim(),
        limit: limitRaw === "" ? Number.NaN : Number(limitRaw),
        currency: currencySelect.value as LifeCurrency,
      };
      void setBudget(appBudgetHost(this.app), input).then((result) => {
        if (result.ok) {
          new Notice(t("features.life-os.70e2b016", { v0: result.path }));
          this.close();
          return;
        }
        new Notice(t("features.life-os.9c37a296", { v0: result.code, v1: result.message }), 9000);
      });
    });
  }
}

/** `plan.lifeOs === true` 时由 `main.ts` 调用一次。 */
export function registerSetBudgetCommand(host: BudgetCommandHost): void {
  host.addCommand({
    id: SET_BUDGET_COMMAND_ID,
    name: t("features.life-os.283ab6b8"),
    callback: () => {
      new SetBudgetModal(host.app, host.settings).open();
    },
  });
}
