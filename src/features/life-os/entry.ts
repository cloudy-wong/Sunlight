/**
 * P-64 / F7-L6 · Life OS 移动端录入：三个数字输入 + 保存。
 *
 * 写入口径（卡片「动作序列」第 4 步与边界表第 6 行）：
 *  - 保存走**一次** `Vault.process`（`ANCHORS#VaultProcess`），只改目标键；
 *  - 目标键之外的行逐字节保留（`mood`/`weather`/未知键/`schemaVersion` 都不动，A5 的逐字相等靠这个）；
 *  - 默认值只在读取时补、不落盘（`C-01` §5.3）：缺 `type`/`schemaVersion` 的旧日记不会因为保存睡眠而被顺手补键；
 *    只有**新建**文件（文件不存在）时才写最小头（`type`/`schemaVersion`/`date`），否则用 create 而不是 process；
 *  - 库只读/文件权限拒绝 → `{ok:false, code:"LIFE-READONLY"}`，输入框保留用户值、不回填旧值；
 *  - 校验错误沿用 P-63 的 `LIFE-E01…E04`，本卡不新增前缀。
 *
 * 表单 DOM 与写入分离：`renderEntryForm()` 只建 DOM，`saveJournalEntry()` 是纯写入入口（单测直接调它）。
 */
import { roundHalfUp, validateJournal, validateLedger } from "./schema";
import { t } from "../../core/i18n/index";

/** 手改标记（卡片 A5：`source: user`）；`merge.ts` 与本文件共用同一个字面量。 */
export const USER_SOURCE_TAG = "user" as const;
/** Oura 判重指纹键（带此键的日记 = 由导入写入，用户手改后仍保留）。 */
export const OURA_HASH_KEY = "oura_source_hash" as const;
/** 来源键（`source: oura` / `source: user`）。 */
export const OURA_SOURCE_KEY = "source" as const;

export interface LifeOsEntryPatch {
  sleep_hours?: number;
  exercise_min?: number;
  amount?: number;
}

export type LifeOsSaveCode = "LIFE-READONLY" | "LIFE-E01" | "LIFE-E02" | "LIFE-E03" | "LIFE-E04";

export interface LifeOsSaveOk {
  readonly ok: true;
  /** 实际被写的键（目标键；值未变时不重复写，见 `changedKeys.length === 0`）。 */
  readonly changedKeys: string[];
}

export interface LifeOsSaveFail {
  readonly ok: false;
  readonly code: LifeOsSaveCode;
  readonly message: string;
}

export type LifeOsSaveResult = LifeOsSaveOk | LifeOsSaveFail;

export interface LifeOsVaultLike {
  getAbstractFileByPath(path: string): unknown | null;
  process(file: never, fn: (data: string) => string): Promise<string>;
  create(path: string, data: string): Promise<unknown>;
}

export interface LifeOsSaveHost {
  readonly vault: LifeOsVaultLike;
  /** `ST04` 前向版本只读 / 库挂载为只读：直接短路成 `LIFE-READONLY`，不触碰文件。 */
  readonly readOnly?: boolean;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 目标文件：睡眠/运动归 Journal，支出归 Ledger（`C-01` §2 的 type 分派）。 */
export function targetPathOf(field: keyof LifeOsEntryPatch, date: string): string {
  return field === "amount" ? `Ledger/${date}.md` : `Journal/${date}.md`;
}

interface SplitNote {
  readonly head: string;
  readonly block: string[] | null;
  readonly tail: string;
  readonly eol: string;
}

/** 只切 frontmatter 的行数组，不解析 YAML：未知键/缩进/行序原样保留。 */
export function splitRawFrontmatter(text: string): SplitNote {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(text);
  if (match === null) {
    return { head: "", block: null, tail: text, eol };
  }
  const head = match[1] ?? "";
  const block = (match[2] ?? "").split(/\r?\n/);
  const closing = match[3] ?? "";
  const consumed = head.length + (match[2] ?? "").length + closing.length;
  return { head, block, tail: text.slice(consumed), eol };
}

function yamlNumber(value: number): string {
  return String(value);
}

function yamlScalar(value: number | string): string {
  return typeof value === "number" ? yamlNumber(value) : value;
}

/**
 * 把 `patch` 写进 frontmatter 文本（数值或字符串值）：命中的键**原地换值**，没命中的键插在
 * `---` 前；其余字节（含未知键、缩进、行尾、正文）逐字不动。
 *
 * `saveJournalEntry` 用它把 `source: user` 与数值键写在**同一次** `Vault.process` 里
 * （手改 Oura 日记时保留 `oura_source_hash` 不动）。
 */
export function patchFrontmatterValues(text: string, patch: Record<string, number | string>): string {
  const split = splitRawFrontmatter(text);
  const eol = split.eol;
  if (split.block === null) {
    const lines = Object.entries(patch).map(([key, value]) => `${key}: ${yamlScalar(value)}`);
    return `---${eol}${lines.join(eol)}${eol}---${eol}${text}`;
  }
  const block = [...split.block];
  const pending = new Map(Object.entries(patch));
  for (let index = 0; index < block.length; index += 1) {
    const match = /^([A-Za-z_][\w-]*)\s*:/.exec(block[index] ?? "");
    if (match === null) {
      continue;
    }
    const key = match[1] ?? "";
    const value = pending.get(key);
    if (value === undefined) {
      continue;
    }
    block[index] = `${key}: ${yamlScalar(value)}`;
    pending.delete(key);
  }
  for (const [key, value] of pending) {
    block.push(`${key}: ${yamlScalar(value)}`);
  }
  return `${split.head}${block.join(eol)}${eol}---${eol}${split.tail}`;
}

/** 纯数值版本（P-64 既有调用/测试口径；行为与 `patchFrontmatterValues` 相同）。 */
export function patchFrontmatterText(text: string, patch: Record<string, number>): string {
  return patchFrontmatterValues(text, patch);
}

/** 只有文件不存在时才走到这里：最小头（`C-01` §1 第 2 条），不做迁移、不补默认值。 */
export function buildNewNoteText(
  kind: "journal" | "ledger",
  date: string,
  patch: Record<string, number>,
): string {
  const lines = [
    "---",
    `type: ${kind}`,
    "schemaVersion: 2",
    `date: ${date}`,
    ...Object.entries(patch).map(([key, value]) => `${key}: ${yamlNumber(value)}`),
    "---",
    "",
  ];
  return lines.join("\n");
}

function isReadOnlyError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /EACCES|EPERM|EROFS|read[- ]?only|只读/i.test(text);
}

function validatePatch(patch: LifeOsEntryPatch): LifeOsSaveResult | null {
  const journal: Record<string, unknown> = {};
  if (patch.sleep_hours !== undefined) {
    journal.sleep_hours = patch.sleep_hours;
  }
  if (patch.exercise_min !== undefined) {
    journal.exercise_min = patch.exercise_min;
  }
  if (Object.keys(journal).length > 0) {
    const result = validateJournal(journal);
    if (!result.ok) {
      const issue = result.errors[0];
      return { ok: false, code: (issue?.code ?? "LIFE-E03") as LifeOsSaveCode, message: issue?.reason ?? "校验失败" };
    }
  }
  if (patch.amount !== undefined) {
    const result = validateLedger({ amount: patch.amount });
    if (!result.ok) {
      const issue = result.errors[0];
      return { ok: false, code: (issue?.code ?? "LIFE-E03") as LifeOsSaveCode, message: issue?.reason ?? "校验失败" };
    }
  }
  return null;
}

function normalizedPatch(patch: LifeOsEntryPatch): Record<string, number> {
  const out: Record<string, number> = {};
  if (patch.sleep_hours !== undefined) {
    out.sleep_hours = roundHalfUp(patch.sleep_hours, 1);
  }
  if (patch.exercise_min !== undefined) {
    out.exercise_min = Math.round(patch.exercise_min);
  }
  if (patch.amount !== undefined) {
    out.amount = roundHalfUp(patch.amount, 2);
  }
  return out;
}

/**
 * `saveJournalEntry(host, date, patch)` —— 卡片接口契约主入口。
 *
 * 一次 `Vault.process` 只写目标键；文件不存在时 `Vault.create` 写最小头。
 * `changedKeys` 是目标键里**值真的变了**的那些（`process` 仍只调一次；同值重存不产生二次写）。
 */
export async function saveJournalEntry(
  host: LifeOsSaveHost,
  date: string,
  patch: LifeOsEntryPatch,
): Promise<LifeOsSaveResult> {
  if (!ISO_DATE_RE.test(date)) {
    return { ok: false, code: "LIFE-E03", message: `date 必须是 YYYY-MM-DD（收到 ${date}）` };
  }
  const invalid = validatePatch(patch);
  if (invalid !== null) {
    return invalid;
  }
  const values = normalizedPatch(patch);
  const keys = Object.keys(values);
  if (keys.length === 0) {
    return { ok: false, code: "LIFE-E03", message: "没有可保存的字段" };
  }
  if (host.readOnly === true) {
    return { ok: false, code: "LIFE-READONLY", message: "库为只读（ST04/只读挂载），未写盘" };
  }

  const changedKeys: string[] = [];
  try {
    const groups: Array<{ kind: "journal" | "ledger"; keys: string[] }> = [
      { kind: "journal", keys: keys.filter((key) => key !== "amount") },
      { kind: "ledger", keys: keys.filter((key) => key === "amount") },
    ];
    for (const group of groups) {
      if (group.keys.length === 0) {
        continue;
      }
      const path = targetPathOf(group.keys[0] as keyof LifeOsEntryPatch, date);
      const groupPatch: Record<string, number> = {};
      for (const key of group.keys) {
        groupPatch[key] = values[key] ?? 0;
      }
      const abstract = host.vault.getAbstractFileByPath(path);
      if (abstract === null) {
        await host.vault.create(path, buildNewNoteText(group.kind, date, groupPatch));
        changedKeys.push(...group.keys);
        continue;
      }
      let written: string[] = [];
      await host.vault.process(abstract as never, (text) => {
        const before = splitRawFrontmatter(text);
        const beforeKeys = new Map<string, string>();
        for (const line of before.block ?? []) {
          const match = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
          if (match !== null && match[1] !== undefined) {
            beforeKeys.set(match[1], (match[2] ?? "").trim());
          }
        }
        written = group.keys.filter((key) => beforeKeys.get(key) !== String(groupPatch[key]));
        const values: Record<string, number | string> = { ...groupPatch };
        // 卡片 A5：用户通过真实录入表单改一条 Oura 写过的日记 → 同一次 process 里把 `source`
        // 置 `user`（`oura_source_hash` 原样保留，供判重/追溯）。只改数值键、且确实有变化时才置。
        const ouraStamped =
          beforeKeys.has(OURA_HASH_KEY) || beforeKeys.get(OURA_SOURCE_KEY) === "oura";
        if (group.kind === "journal" && ouraStamped && written.length > 0) {
          values[OURA_SOURCE_KEY] = USER_SOURCE_TAG;
        }
        return patchFrontmatterValues(text, values);
      });
      changedKeys.push(...written);
    }
  } catch (error) {
    if (isReadOnlyError(error)) {
      return {
        ok: false,
        code: "LIFE-READONLY",
        message: `库为只读，未写盘（${error instanceof Error ? error.message : String(error)}）`,
      };
    }
    return {
      ok: false,
      code: "LIFE-E01",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  return { ok: true, changedKeys };
}

/* ------------------------------------------------------------------ *
 * 表单 DOM（Obsidian 的 createEl 增强子集；单测不实例化，只测上面的纯函数）
 * ------------------------------------------------------------------ */

export interface EntryFormHost {
  save(date: string, patch: LifeOsEntryPatch): Promise<LifeOsSaveResult>;
  today: string;
}

export interface EntryFormControls {
  readonly root: HTMLElement;
  readonly dateInput: HTMLInputElement;
  readonly inputs: Record<"sleep_hours" | "exercise_min" | "amount", HTMLInputElement>;
  readonly saveButton: HTMLButtonElement;
  readonly statusEl: HTMLElement;
}

function makeNumberInput(container: HTMLElement, field: string, label: string, step: string): HTMLInputElement {
  const wrap = container.createDiv({ cls: "sl-lifeos-field" });
  wrap.createEl("label", { cls: "sl-lifeos-label", text: label, attr: { for: `sl-lifeos-${field}` } });
  const input = wrap.createEl("input", {
    cls: "sl-lifeos-input",
    attr: { id: `sl-lifeos-${field}`, type: "number", step, inputmode: "decimal", "data-field": field },
  });
  return input;
}

/** 移动端录入表单：日期 + 睡眠/运动/支出三个数字输入 + 保存（控件高度 ≥44px 由 styles.css 保证）。 */
export function renderEntryForm(container: HTMLElement, host: EntryFormHost): EntryFormControls {
  const root = container.createDiv({ cls: "sl-lifeos-form" });
  const dateWrap = root.createDiv({ cls: "sl-lifeos-field" });
  dateWrap.createEl("label", { cls: "sl-lifeos-label", text: t("features.life-os.b6fed9af"), attr: { for: "sl-lifeos-date" } });
  const dateInput = dateWrap.createEl("input", {
    cls: "sl-lifeos-input",
    attr: { id: "sl-lifeos-date", type: "date", "data-field": "date" },
  });
  dateInput.value = host.today;
  const inputs = {
    sleep_hours: makeNumberInput(root, "sleep_hours", "睡眠（小时）", "0.1"),
    exercise_min: makeNumberInput(root, "exercise_min", "运动（分钟）", "1"),
    amount: makeNumberInput(root, "amount", "支出（元）", "0.01"),
  };
  const saveButton = root.createEl("button", { cls: "sl-lifeos-save", text: t("features.life-os.fadf24db") });
  const statusEl = root.createDiv({ cls: "sl-lifeos-status" });
  statusEl.setAttr("role", "status");

  saveButton.addEventListener("click", () => {
    const patch: LifeOsEntryPatch = {};
    const sleep = inputs.sleep_hours.value.trim();
    const exercise = inputs.exercise_min.value.trim();
    const amount = inputs.amount.value.trim();
    if (sleep !== "") {
      patch.sleep_hours = Number(sleep);
    }
    if (exercise !== "") {
      patch.exercise_min = Number(exercise);
    }
    if (amount !== "") {
      patch.amount = Number(amount);
    }
    if (Object.keys(patch).length === 0) {
      statusEl.setText(t("features.life-os.9b670ec8"));
      return;
    }
    void host.save(dateInput.value, patch).then((result) => {
      if (result.ok) {
        statusEl.setText(t("features.life-os.744d26b9", { v0: result.changedKeys.join("、") || t("features.life-os.208a9a7e") }));
        statusEl.removeClass("sl-lifeos-error");
        for (const input of Object.values(inputs)) {
          input.value = "";
        }
        return;
      }
      // 失败不回填旧值、不清空输入框（边界表第 6 行）。
      statusEl.setText(`${result.code} ${result.message}`);
      statusEl.addClass("sl-lifeos-error");
    });
  });

  return { root, dateInput, inputs, saveButton, statusEl };
}
