import { asTFile } from "../../core/util/tfile";
/**
 * P-65 · 生产入口（装配层）：把 `merge.ts` / `oura-import.ts` / `network-guard.ts` / `oauth.ts`
 * 真正接到插件上，而不是只在证据脚本里调用内核模块。
 *
 * 三条硬口径（对应第 2 轮审计 F3/F4/F5）：
 *  1. **导入命令**：`Sunlight: 导入 Oura 导出` → 打开一个带 `<input type=file>` 的 Modal（文件选择）
 *     → 读文件文本 → `importOuraFile()`（真实 `app.vault`、真实 `EventBus`）。重复导入同一文件时
 *     提示「已导入过」（按 `source_hash` 台账判重，A3）。
 *  2. **真实写入适配**：`MergeVault` 由 `app.vault` 适配 —— `.md` 走 `Vault.create` / `Vault.process`，
 *     台账/锁等非 `.md` 走 `adapter`；导入台账落库内 `Sunlight/oura-imports.json`。
 *  3. **直连留痕**：`appendOuraDecision()` 把 ADR-17 记录追加进库内 `DECISIONS.md`（由设置页在
 *     `enableOuraDirect({confirm:true})` 成功后调用；本模块不做出网判定）。
 *
 * 本文件是「宿主装配」层，允许 import obsidian；life-os 的纯逻辑模块仍不 import obsidian。
 */
import { Modal, Notice, type App } from "obsidian";
import type { EventBus } from "../../core/event-bus/bus";
import { nextMutationId } from "../../core/mutation/mutation-id";
import type { SunlightSettings } from "../../core/settings/schema";
import {
  OURA_LEDGER_PATH,
  importOuraFile,
  parseJournalSnapshot,
  type ImportOuraResult,
  type MergeNoteSnapshot,
  type MergeVault,
} from "./merge";
import type { OuraDirectDecision } from "./oauth";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";

/** 命令面板里显示为「Sunlight: 导入 Oura 导出」。 */
export const OURA_IMPORT_COMMAND_ID = "import-oura";
export const OURA_IMPORT_COMMAND_NAME = t("features.life-os.33e9c1a9");
/** 直连 ADR 的库内留痕文件（与仓库根 `DECISIONS.md` 的 ADR-17 同一份文本）。 */
export const OURA_DECISION_NOTE = "DECISIONS.md";

/** `app.vault` → `MergeVault`（`.md` 用平台原子写；台账/锁走 adapter）。 */
export function appMergeVault(app: App): MergeVault {
  const vault = app.vault;
  const adapter = vault.adapter;

  async function ensureParent(path: string): Promise<void> {
    const slash = path.lastIndexOf("/");
    if (slash <= 0) {
      return;
    }
    const folder = path.slice(0, slash);
    if (vault.getAbstractFileByPath(folder) !== null) {
      return;
    }
    try {
      await vault.createFolder(folder);
    } catch {
      // 并发下另一个窗口已建目录：忽略（后续 create 会给出真实错误）。
    }
  }

  return {
    async listJournalNotes(): Promise<readonly MergeNoteSnapshot[]> {
      const notes: MergeNoteSnapshot[] = [];
      for (const file of vault.getMarkdownFiles()) {
        if (!file.path.startsWith("Journal/")) {
          continue;
        }
        notes.push(parseJournalSnapshot(file.path, await vault.cachedRead(file)));
      }
      return notes;
    },
    async readText(path: string): Promise<string | null> {
      const file = asTFile(vault.getAbstractFileByPath(path));
      if (file !== null) {
        return await vault.read(file);
      }
      if (await adapter.exists(path)) {
        return await adapter.read(path);
      }
      return null;
    },
    async create(path: string, text: string): Promise<unknown> {
      await ensureParent(path);
      return await vault.create(path, text);
    },
    async createFolder(path: string): Promise<unknown> {
      if (vault.getAbstractFileByPath(path) === null) {
        return await vault.createFolder(path);
      }
      return undefined;
    },
    async process(path: string, fn: (text: string) => string): Promise<unknown> {
      const file = asTFile(vault.getAbstractFileByPath(path));
      if (file !== null && path.toLowerCase().endsWith(".md")) {
        return await vault.process(file, fn);
      }
      const current = await adapter.read(path);
      await adapter.write(path, fn(current));
      return undefined;
    },
    async deleteFile(path: string): Promise<unknown> {
      const file = asTFile(vault.getAbstractFileByPath(path));
      if (file !== null) {
        await app.fileManager.trashFile(file);
        return undefined;
      }
      if (await adapter.exists(path)) {
        return await adapter.remove(path);
      }
      return undefined;
    },
  };
}

/** 把 ADR-17 记录追加进库内 `DECISIONS.md`（缺失时写最小头）。 */
export async function appendOuraDecision(app: App, decision: OuraDirectDecision): Promise<string> {
  const adapter = app.vault.adapter;
  const exists = await adapter.exists(OURA_DECISION_NOTE);
  const before = exists ? await adapter.read(OURA_DECISION_NOTE) : "# DECISIONS · Sunlight（库内裁定记录）\n";
  const body = `${before.replace(/\s+$/, "")}\n\n${decision.text}\n`;
  await adapter.write(OURA_DECISION_NOTE, body);
  return OURA_DECISION_NOTE;
}

export interface OuraImportFileInfo {
  readonly name: string;
  readonly size: number;
  readonly at: string;
}

/**
 * 生产导入运行时：命令/Modal 与 CDP 证据共用同一入口。
 * `globalThis.__SL_OURA_PRO__` 只暴露只读探针（最后一次结果/通知/命令打开次数），不改业务。
 */
export interface OuraImportRuntime {
  readonly vault: MergeVault;
  lastResult: ImportOuraResult | null;
  lastFile: OuraImportFileInfo | null;
  lastNotice: string | null;
  lastError: string | null;
  commandOpens: number;
  open(): void;
  importText(text: string, fileName: string): Promise<ImportOuraResult>;
}

export interface OuraRuntimeHost {
  readonly app: App;
  readonly settings: SunlightSettings;
  readonly bus: EventBus;
  addCommand(command: { id: string; name: string; callback: () => void }): unknown;
}

function shortHash(hash: string): string {
  return hash.length > 12 ? `${hash.slice(0, 8)}…${hash.slice(-4)}` : hash;
}

/** 导入结果 → 用户提示文案（A3 的「已导入过」逐字来自这里）。 */
export function ouraImportNotice(result: ImportOuraResult): string {
  if (!result.ok) {
    if (result.code === "E-OURA-PARSE") {
      return `Sunlight: E-OURA-PARSE 文件可能不完整；本次零写入。`;
    }
    return `Sunlight: ${result.code ?? "E-OURA-WRITE"} ${result.message ?? "导入失败"}；本次零写入。`;
  }
  if (result.dedupe) {
    return `Sunlight: 已导入过（source_hash ${shortHash(result.source_hash)}，第 ${result.ledger.seen} 次）；本次未写任何日记。`;
  }
  return (
    `Sunlight: 已导入 ${result.merged} 天` +
    `（空 ${result.empty_days} 天、冲突 ${result.conflict_days} 天、跳过未来 ${result.skipped_future} 条；` +
    `${result.batches} 批，单批最大 ${result.batch_measured_max_ms}ms）。`
  );
}

function createRuntime(host: OuraRuntimeHost): OuraImportRuntime {
  const vault = appMergeVault(host.app);
  const runtime: OuraImportRuntime = {
    vault,
    lastResult: null,
    lastFile: null,
    lastNotice: null,
    lastError: null,
    commandOpens: 0,
    open(): void {
      runtime.commandOpens += 1;
      new OuraImportModal(host.app, runtime).open();
    },
    async importText(text: string, fileName: string): Promise<ImportOuraResult> {
      const mutationId = nextMutationId();
      const startedAt = new Date().toISOString();
      const size = new TextEncoder().encode(text).length;
      runtime.lastFile = { name: fileName, size, at: startedAt };
      let result: ImportOuraResult;
      try {
        result = await importOuraFile({
          text,
          vault,
          bus: host.bus,
          mutationId,
          sessionId: mutationId,
          fileName,
          folder: host.settings.journal.folder,
          lockWaitMs: 5000,
        });
      } catch (error) {
        runtime.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      }
      runtime.lastResult = result;
      runtime.lastError = result.ok ? null : (result.message ?? result.code ?? "E-OURA-WRITE");
      const notice = ouraImportNotice(result);
      runtime.lastNotice = notice;
      new Notice(notice, result.ok && !result.dedupe ? 6000 : 9000);
      return result;
    },
  };
  return runtime;
}

/** 导入 Modal：真实文件选择（`<input type=file>`）+ 持久状态文本（截图/复导入提示都读它）。 */
class OuraImportModal extends Modal {
  private readonly runtime: OuraImportRuntime;
  private statusEl: HTMLElement | null = null;
  private inputEl: HTMLInputElement | null = null;

  constructor(app: App, runtime: OuraImportRuntime) {
    super(app);
    this.runtime = runtime;
  }

  override onOpen(): void {
    this.titleEl.setText(t("features.life-os.33e9c1a9"));
    applyModalA11y(this);
    this.contentEl.createEl("p", {
      text: t("features.life-os.d3fa07cd"),
      cls: "sl-oura-import-desc",
    });
    const row = this.contentEl.createDiv({ cls: "sl-oura-import-row" });
    const button = row.createEl("button", { text: t("features.life-os.21a6f5a8"), cls: "mod-cta" });
    this.inputEl = row.createEl("input", {
      attr: {
        type: "file",
        accept: ".json,.csv,application/json,text/csv",
        "data-role": "oura-file",
        "aria-label": t("features.life-os.33e9c1a9"),
      },
      cls: "sl-oura-file-input",
    });
    this.inputEl.addEventListener("change", () => {
      const file = this.inputEl?.files?.[0];
      if (file === undefined || file === null) {
        return;
      }
      void this.runFile(file);
    });
    button.addEventListener("click", () => {
      this.inputEl?.click();
    });
    this.statusEl = this.contentEl.createDiv({ cls: "sl-oura-import-status", attr: { "data-role": "oura-import-status" } });
    this.statusEl.setText(t("features.life-os.ac7a02aa"));
  }

  private async runFile(file: File): Promise<void> {
    if (this.statusEl !== null) {
      this.statusEl.setText(t("features.life-os.c09e66ac", { v0: file.name, v1: file.size }));
    }
    try {
      const text = await file.text();
      const result = await this.runtime.importText(text, file.name);
      if (this.statusEl !== null) {
        this.statusEl.setText(this.runtime.lastNotice ?? (result.ok ? t("features.life-os.75c33f5c") : t("features.life-os.a01a8d53")));
        this.statusEl.toggleClass("sl-oura-import-error", !result.ok);
      }
    } catch (error) {
      const message = t("features.life-os.b44fb69d", { v0: error instanceof Error ? error.message : String(error) });
      this.runtime.lastError = message;
      if (this.statusEl !== null) {
        this.statusEl.setText(message);
        this.statusEl.addClass("sl-oura-import-error");
      }
      new Notice(message, 8000);
    }
  }

  override onClose(): void {
    this.contentEl.empty();
    this.statusEl = null;
    this.inputEl = null;
  }
}

/**
 * 装配生产入口：注册 `Sunlight: 导入 Oura 导出` 命令，并把运行时挂到 `globalThis.__SL_OURA_PRO__`
 * （只读探针；证据读最后一次 `ImportOuraResult`）。
 */
export function attachOuraRuntime(host: OuraRuntimeHost): OuraImportRuntime {
  const runtime = createRuntime(host);
  host.addCommand({
    id: OURA_IMPORT_COMMAND_ID,
    name: OURA_IMPORT_COMMAND_NAME,
    callback: () => runtime.open(),
  });
  (window as unknown as Record<string, unknown>).__SL_OURA_PRO__ = runtime;
  return runtime;
}

/** 台账路径常量 re-export（证据/文档引用同一份）。 */
export { OURA_LEDGER_PATH };
