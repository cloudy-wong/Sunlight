/**
 * P-57 · 冲突弹窗与坏画布错误面（卡面动作序列 5：三选一 + 记忆本次选择）。
 *
 * 两个面：
 * - `ConflictModal`：写入瞬间发现 mtime/hash 不一致时弹「三选一」（用我的 / 用磁盘 / 另存），
 *   带「记住本次选择（本次会话）」勾选；A1 的「弹窗三选一」与失败模式②（连续弹 3 次）都在这里收口；
 * - `CanvasErrorModal`：坏 JSON 被隔离后由视图层弹出，显示 `E-CANVAS-*` 错误码并提供「恢复自 .bad」
 *   按钮（A4）；恢复动作由调用方注入（`quarantine.ts` 的 `restoreFromBad`）。
 *
 * `ConflictSession` 是纯逻辑（无 DOM）：记忆本次选择、统计 `conflict_cancelled` 等计数，
 * 单测/证据脚本都能直接驱动；DOM 部分只在 `Modal` 子类里，测试用 `tests/mocks/obsidian.ts`。
 */
import { Modal, type App } from "obsidian";
import {
  type CanvasConflictChoice,
  type CanvasConflictPrompt,
  type CanvasConflictReason,
  type CanvasConflictResolver,
} from "./conflict";
import { CHOICE_LABELS } from "./write-canvas";
import { t } from "../../core/i18n/index";
import { applyModalA11y } from "../../core/a11y/dialog";

/** 弹窗标题（A1 证据断言用）。 */
export const CONFLICT_MODAL_TITLE = t("features.canvas-room.3718b672");

/** 错误面标题（A4 证据断言用）。 */
export const CANVAS_ERROR_TITLE = t("features.canvas-room.58752291");

/** 弹窗回传：选择 + 是否勾了「记住本次选择」。 */
export interface CanvasConflictAnswer {
  choice: CanvasConflictChoice;
  remember?: boolean;
}

export type CanvasConflictPromptFn = (info: CanvasConflictPrompt) => Promise<CanvasConflictAnswer>;

/** 会话统计（A6：`conflict_cancelled=3` 直接取这里）。 */
export interface ConflictStats {
  prompted: number;
  conflict_cancelled: number;
  conflict_mine: number;
  conflict_disk: number;
  conflict_save_as: number;
  remembered_hits: number;
}

export interface ConflictSessionSnapshot {
  stats: ConflictStats;
  remembered: CanvasConflictChoice | null;
}

/**
 * 本次会话的冲突决策器（实现 `CanvasConflictResolver`）。
 *
 * - 未记忆 → 调 `prompt`（真实环境 = `ConflictModal`）并计数；
 * - 勾了「记住本次选择」→ 之后同会话的冲突不再弹窗（失败模式②：禁止连续弹 3 次）；
 * - 记忆只覆盖本次会话（进程内），不写设置、不跨重启。
 */
export class ConflictSession implements CanvasConflictResolver {
  readonly stats: ConflictStats = {
    prompted: 0,
    conflict_cancelled: 0,
    conflict_mine: 0,
    conflict_disk: 0,
    conflict_save_as: 0,
    remembered_hits: 0,
  };
  private remembered: CanvasConflictChoice | null = null;

  constructor(private readonly prompt: CanvasConflictPromptFn) {}

  get rememberedChoice(): CanvasConflictChoice | null {
    return this.remembered;
  }

  /** A6：连续「取消」三次 → `conflict_cancelled` = 3，且每轮都必须真的弹过窗。 */
  async resolve(info: CanvasConflictPrompt): Promise<CanvasConflictChoice> {
    if (this.remembered !== null) {
      this.stats.remembered_hits += 1;
      return this.remembered;
    }
    const answer = await this.prompt(info);
    this.stats.prompted += 1;
    if (answer.remember === true) {
      this.remembered = answer.choice;
    }
    switch (answer.choice) {
      case "cancel":
        this.stats.conflict_cancelled += 1;
        break;
      case "mine":
        this.stats.conflict_mine += 1;
        break;
      case "disk":
        this.stats.conflict_disk += 1;
        break;
      case "save-as":
        this.stats.conflict_save_as += 1;
        break;
      default:
        break;
    }
    return answer.choice;
  }

  /** 忘掉记忆（测试/换文件时用）。 */
  forget(): void {
    this.remembered = null;
  }

  snapshot(): ConflictSessionSnapshot {
    return { stats: { ...this.stats }, remembered: this.remembered };
  }
}

function conflictReasonLabel(reason: CanvasConflictReason): string {
  return reason === "hash" ? "内容已被外部修改（hash 不一致）" : "文件时间戳已变（mtime 不一致）";
}

function basename(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/**
 * A1 的三选一弹窗。按钮顺序固定「用我的 / 用磁盘 / 另存」，另给一个「取消」；
 * 勾选框为「记住本次选择（本次会话）」。选择通过构造注入的回调交回 `ConflictSession`。
 */
export class ConflictModal extends Modal {
  private answered = false;
  private rememberEl: HTMLInputElement | null = null;

  constructor(
    app: App,
    private readonly info: CanvasConflictPrompt,
    private readonly answer: (value: CanvasConflictAnswer) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    applyModalA11y(this, CONFLICT_MODAL_TITLE);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: CONFLICT_MODAL_TITLE, cls: "sunlight-conflict-title" });
    contentEl.createEl("p", {
      text: t("features.canvas-room.6940c374", { v0: basename(this.info.path), v1: conflictReasonLabel(this.info.reason) }),
      cls: "sunlight-conflict-reason",
    });
    contentEl.createEl("p", {
      text: t("features.canvas-room.91db20b5", { v0: this.info.actual.mtime, v1: this.info.actual.hash.slice(0, 12) }) +
        t("features.canvas-room.245a7764", { v0: this.info.expected.mtime, v1: this.info.expected.hash.slice(0, 12) }),
      cls: "sunlight-conflict-detail",
    });
    contentEl.createEl("p", {
      text: t("features.canvas-room.37ce044f"),
      cls: "sunlight-conflict-hint",
    });

    const row = contentEl.createDiv({ cls: "sunlight-conflict-actions" });
    for (const choice of ["mine", "disk", "save-as"] as const) {
      const button = row.createEl("button", { text: t(CHOICE_LABELS[choice]), cls: "sunlight-conflict-choice" });
      button.setAttr("data-conflict-choice", choice);
      button.onclick = () => this.finish(choice);
    }
    const cancel = row.createEl("button", { text: t(CHOICE_LABELS.cancel), cls: "sunlight-conflict-cancel" });
    cancel.setAttr("data-conflict-choice", "cancel");
    cancel.onclick = () => this.finish("cancel");

    const rememberRow = contentEl.createEl("label", { cls: "sunlight-conflict-remember" });
    const remember = rememberRow.createEl("input", { attr: { type: "checkbox" } });
    this.rememberEl = remember as HTMLInputElement;
    rememberRow.createSpan({ text: t("features.canvas-room.8cc38bc8") });
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  private finish(choice: CanvasConflictChoice): void {
    if (this.answered) {
      return;
    }
    this.answered = true;
    this.answer({ choice, remember: this.rememberEl?.checked === true });
    this.close();
  }
}

/** 生产环境的弹窗 prompt：把 `ConflictModal` 包成 `ConflictSession` 需要的 Promise 接口。 */
export function modalConflictPrompt(app: App): CanvasConflictPromptFn {
  return (info) =>
    new Promise<CanvasConflictAnswer>((resolve) => {
      new ConflictModal(app, info, resolve).open();
    });
}

/** 坏画布错误面需要展示的最小信息（来自 `quarantine.ts` 的 `.err.json` 记录）。 */
export interface CanvasErrorSurfaceInfo {
  code: string;
  message: string;
  path: string;
  badPath: string;
  errPath?: string;
}

export interface CanvasErrorModalHandlers {
  /** 点「恢复自 .bad」时执行；返回 `false` 表示恢复失败、保持弹窗。 */
  onRestore?: () => Promise<boolean> | boolean;
}

/**
 * A4 的错误面：`E-CANVAS-*` 错误码 + 原文件路径 + 「恢复自 .bad」按钮。
 * 只负责展示与回传动作，恢复本身在 `quarantine.ts`（不在此处写库）。
 */
export class CanvasErrorModal extends Modal {
  constructor(
    app: App,
    private readonly info: CanvasErrorSurfaceInfo,
    private readonly handlers: CanvasErrorModalHandlers = {},
  ) {
    super(app);
  }

  override onOpen(): void {
    applyModalA11y(this, CANVAS_ERROR_TITLE);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: CANVAS_ERROR_TITLE, cls: "sunlight-canvas-error-title" });
    contentEl.createEl("div", {
      text: t("features.canvas-room.cfed3cfc", { v0: this.info.code }),
      cls: "sunlight-canvas-error-code",
      attr: { "data-canvas-error-code": this.info.code },
    });
    contentEl.createEl("p", { text: this.info.message, cls: "sunlight-canvas-error-message" });
    contentEl.createEl("p", { text: t("features.canvas-room.875edd13", { v0: this.info.path }) });
    contentEl.createEl("p", { text: t("features.canvas-room.01092bfb", { v0: this.info.badPath }) });
    if (this.info.errPath !== undefined) {
      contentEl.createEl("p", { text: t("features.canvas-room.f56f19c4", { v0: this.info.errPath }) });
    }

    const row = contentEl.createDiv({ cls: "sunlight-canvas-error-actions" });
    const restore = row.createEl("button", { text: t("features.canvas-room.7be46330"), cls: "sunlight-canvas-error-restore" });
    restore.onclick = () => {
      const onRestore = this.handlers.onRestore;
      if (onRestore === undefined) {
        return;
      }
      void Promise.resolve(onRestore()).then((ok) => {
        if (ok !== false) {
          this.close();
        }
      });
    };
    const close = row.createEl("button", { text: t("features.canvas-room.6c14bd7f"), cls: "sunlight-canvas-error-close" });
    close.onclick = () => this.close();
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
