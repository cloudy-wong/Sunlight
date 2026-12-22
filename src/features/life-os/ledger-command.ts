/**
 * completeness B2 · 命令 `new-ledger-entry`（逐笔账本 + 收入）。
 *
 * Modal：日期（默认本地今天）、商户、金额、收/支、币种、分类（输入商户/金额后自动带出，
 * 可手改）、账户（`settings.ledger.accounts` 候选）。提交走 `createLedgerEntry()`；
 * 成功 Notice 带路径，失败 Notice 带错误码且 Modal 不关闭（用户可改）。
 *
 * 装配：仅 `main.ts` 的 `plan.lifeOs === true` 分支注册（C-03 §6：`ledger.*` → `flags.lifeOs`）。
 */
import { Modal, Notice, type App } from "obsidian";
import type { SunlightSettings } from "../../core/settings/schema";
import { localDate } from "../../core/time/dates";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";
import { classifyLedger } from "./classify";
import {
  LEDGER_FOLDER,
  createLedgerEntry,
  type LedgerEntryHost,
  type LedgerEntryInput,
} from "./ledger";
import type { LifeCurrency, LifeDirection } from "./schema";

/** 命令面板里显示为「Sunlight: 新建账目」。 */
export const NEW_LEDGER_ENTRY_COMMAND_ID = "new-ledger-entry";

export interface LedgerCommandHost {
  app: App;
  settings: SunlightSettings;
  addCommand(command: { id: string; name: string; callback: () => void }): unknown;
}

const CURRENCIES: readonly LifeCurrency[] = ["CNY", "USD", "EUR"];

/** `app.vault` → `LedgerEntryHost`（生产路径；`createFolder` 用于首次写盘自动建 `Ledger/`）。 */
export function appLedgerHost(app: App): LedgerEntryHost {
  const vault = app.vault;
  return {
    vault: {
      getAbstractFileByPath: (path) => vault.getAbstractFileByPath(path),
      create: (path, data) => vault.create(path, data),
      createFolder: (path) => vault.createFolder(path),
    },
  };
}

function addField(container: HTMLElement, label: string, field: string): HTMLElement {
  const wrap = container.createDiv({ cls: "sl-ledger-field" });
  wrap.createEl("label", { cls: "sl-ledger-label", text: label, attr: { for: `sl-ledger-${field}` } });
  return wrap;
}

class NewLedgerEntryModal extends Modal {
  private categoryTouched = false;

  constructor(
    app: App,
    private readonly settings: SunlightSettings,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(t("features.life-os.2a15bfa0"));
    applyModalA11y(this);
    const ledger = this.settings.ledger;

    const dateWrap = addField(this.contentEl, t("features.life-os.b6fed9af"), "date");
    const dateInput = dateWrap.createEl("input", {
      attr: { id: "sl-ledger-date", type: "date", "data-field": "date" },
    }) as HTMLInputElement;
    dateInput.value = localDate(new Date());

    const merchantWrap = addField(this.contentEl, t("features.life-os.6c4dde33"), "merchant");
    const merchantInput = merchantWrap.createEl("input", {
      attr: { id: "sl-ledger-merchant", type: "text", "data-field": "merchant" },
    }) as HTMLInputElement;

    const amountWrap = addField(this.contentEl, t("features.life-os.34943c40"), "amount");
    const amountInput = amountWrap.createEl("input", {
      attr: { id: "sl-ledger-amount", type: "number", step: "0.01", inputmode: "decimal", "data-field": "amount" },
    }) as HTMLInputElement;

    const directionWrap = addField(this.contentEl, t("features.life-os.5ccbe94e"), "direction");
    const directionSelect = directionWrap.createEl("select", {
      attr: { id: "sl-ledger-direction", "data-field": "direction" },
    }) as HTMLSelectElement;
    for (const value of ["out", "in"] as const) {
      directionSelect.createEl("option", {
        text: value === "out" ? t("features.life-os.eb515982") : t("features.life-os.aaaf7ca1"),
        attr: { value },
      });
    }
    directionSelect.value = "out";

    const currencyWrap = addField(this.contentEl, t("features.life-os.a81ab5e1"), "currency");
    const currencySelect = currencyWrap.createEl("select", {
      attr: { id: "sl-ledger-currency", "data-field": "currency" },
    }) as HTMLSelectElement;
    for (const value of CURRENCIES) {
      currencySelect.createEl("option", { text: value, attr: { value } });
    }
    currencySelect.value = "CNY";

    const categoryWrap = addField(this.contentEl, t("features.life-os.435c5259"), "category");
    const categoryInput = categoryWrap.createEl("input", {
      attr: { id: "sl-ledger-category", type: "text", "data-field": "category" },
    }) as HTMLInputElement;
    categoryInput.value = ledger.defaultCategory;

    const accountWrap = addField(this.contentEl, t("features.life-os.c3d92b20"), "account");
    const accountInput = accountWrap.createEl("input", {
      attr: {
        id: "sl-ledger-account",
        type: "text",
        "data-field": "account",
        list: "sl-ledger-account-options",
      },
    }) as HTMLInputElement;
    const datalist = accountWrap.createEl("datalist", { attr: { id: "sl-ledger-account-options" } });
    for (const account of ledger.accounts) {
      datalist.createEl("option", { attr: { value: account } });
    }

    const refreshCategory = (): void => {
      if (this.categoryTouched) {
        return;
      }
      const amount = Number(amountInput.value);
      const classification = classifyLedger({
        merchant: merchantInput.value,
        amount: amountInput.value.trim() === "" ? Number.NaN : amount,
        rules: ledger.rules,
        amountRanges: ledger.amountRanges,
        defaultCategory: ledger.defaultCategory,
      });
      categoryInput.value = classification.category;
    };
    merchantInput.addEventListener("input", refreshCategory);
    amountInput.addEventListener("input", refreshCategory);
    categoryInput.addEventListener("input", () => {
      this.categoryTouched = true;
    });

    const actions = this.contentEl.createDiv({ cls: "modal-button-container" });
    const save = actions.createEl("button", { text: t("features.life-os.fadf24db"), cls: "mod-cta" });
    const cancel = actions.createEl("button", { text: t("features.life-os.4d0b4688") });
    cancel.addEventListener("click", () => this.close());

    save.addEventListener("click", () => {
      const amountRaw = amountInput.value.trim();
      const input: LedgerEntryInput = {
        date: dateInput.value,
        amount: amountRaw === "" ? Number.NaN : Number(amountRaw),
        currency: currencySelect.value as LifeCurrency,
        category: categoryInput.value.trim() === "" ? ledger.defaultCategory : categoryInput.value.trim(),
        account: accountInput.value.trim(),
        direction: directionSelect.value as LifeDirection,
        merchant: merchantInput.value.trim(),
      };
      void createLedgerEntry(appLedgerHost(this.app), input).then((result) => {
        if (result.ok) {
          new Notice(t("features.life-os.6287d12e", { v0: result.path }));
          this.close();
          return;
        }
        new Notice(t("features.life-os.c6c06ac1", { v0: result.code, v1: result.message }), 9000);
      });
    });
  }
}

/** `plan.lifeOs === true` 时由 `main.ts` 调用一次。 */
export function registerNewLedgerEntryCommand(host: LedgerCommandHost): void {
  host.addCommand({
    id: NEW_LEDGER_ENTRY_COMMAND_ID,
    name: t("features.life-os.2a15bfa0"),
    callback: () => {
      new NewLedgerEntryModal(host.app, host.settings).open();
    },
  });
}

/** `Ledger/` 目录常量 re-export（证据/文档引用同一份）。 */
export { LEDGER_FOLDER };
