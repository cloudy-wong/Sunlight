// Sunlight · 工作台卡片 → 域入口（v1.1-completeness P0c；U1：research 接 open-sources）
//
// 卡片可点击的单一映射：每个域对应一条已注册命令；没有命令的域（automation）
// 回退为「打开该域作用域的工作台」（WorkbenchViewState.flag，C-02）。
// 只做纯映射，DOM 事件在 workbench.ts 里接。

import type { App } from "obsidian";
import { DOMAIN_FLAGS, type DomainFlag, type SunlightSettings } from "../settings/schema";

/** 与 `workbench.ts` 的 `WORKBENCH_VIEW_TYPE` 同值；不 import 以避免 workbench ↔ domain-actions 循环。 */
const WORKBENCH_VIEW = "sunlight-workbench" as const;

export interface DomainAction {
  readonly flag: DomainFlag;
  /** 命令 id（不含 `sunlight:` 前缀）；null = 没有专用命令，回退到域作用域工作台。 */
  readonly commandId: string | null;
}

/**
 * 与各 feature 的 `*_COMMAND_ID` 常量逐字一致（单测用常量再核对一次，避免抄错）。
 * 命令 id 在平台注册时统一加 `sunlight:` 前缀（见 `main.ts` 的 addCommand）。
 */
export const DOMAIN_ACTIONS: Record<DomainFlag, DomainAction> = {
  tasks: { flag: "tasks", commandId: "open-task-table" },
  basesQuery: { flag: "basesQuery", commandId: "run-query" },
  capture: { flag: "capture", commandId: "capture-uri" },
  journal: { flag: "journal", commandId: "open-journal" },
  projects: { flag: "projects", commandId: "open-project-panel" },
  automation: { flag: "automation", commandId: null },
  library: { flag: "library", commandId: "open-library" },
  research: { flag: "research", commandId: "open-sources" },
  docs: { flag: "docs", commandId: "open-doc" },
  lifeOs: { flag: "lifeOs", commandId: "open-lifeos" },
  crm: { flag: "crm", commandId: "open-followup" },
  webclip: { flag: "webclip", commandId: "open-webclip" },
  pdfAnnot: { flag: "pdfAnnot", commandId: "open-pdf-annotations" },
  canvasRoom: { flag: "canvasRoom", commandId: "create-control-room" },
};

export interface DomainCard {
  readonly flag: DomainFlag;
  readonly commandId: string | null;
}

/** 工作台当前应渲染的卡片（只含已开启的域，顺序与 DOMAIN_FLAGS 一致）。 */
export function domainCards(settings: Pick<SunlightSettings, "flags">): DomainCard[] {
  return DOMAIN_FLAGS.filter((flag) => settings.flags[flag] === true).map((flag) => ({
    flag,
    commandId: DOMAIN_ACTIONS[flag].commandId,
  }));
}

/** 完整命令 id（平台注册时统一加 `sunlight:`）。 */
export function platformCommandId(commandId: string): string {
  return commandId.startsWith("sunlight:") ? commandId : `sunlight:${commandId}`;
}

/**
 * 执行一次卡片动作：有命令 → 执行命令；无命令 → 打开该域作用域的工作台。
 * 返回是否走了「命令」分支（证据/单测可断言）。
 */
export async function runDomainAction(app: App, flag: DomainFlag): Promise<"command" | "workbench"> {
  const action = DOMAIN_ACTIONS[flag];
  if (action.commandId !== null) {
    const id = platformCommandId(action.commandId);
    const executed = (app as unknown as { commands?: { executeCommandById?(commandId: string): boolean } })
      .commands?.executeCommandById?.(id);
    if (executed !== false) {
      return "command";
    }
  }
  const leaf = app.workspace.getLeaf(true);
  await leaf.setViewState({
    type: WORKBENCH_VIEW,
    active: true,
    state: { schemaVersion: 1, viewType: WORKBENCH_VIEW, flag },
  });
  // C-02 / A5：deferred leaf 在访问 DOM 前先让平台加载完成（与 workbench.loadDeferredLeaf 同义）。
  const deferred = leaf as unknown as { isDeferred?: boolean; loadIfDeferred?(): Promise<void> };
  if (deferred.isDeferred === true && typeof deferred.loadIfDeferred === "function") {
    await deferred.loadIfDeferred();
  }
  return "workbench";
}
