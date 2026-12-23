// Sunlight · 视图注册表与打开动作（main.ts 保持 ≤120 行的装配层）
import { Notice, type App, type ItemView, type WorkspaceLeaf } from "obsidian";
import type { SunlightSettings } from "../settings/schema";
import { planForSettings } from "../settings/gating";
import { t } from "../i18n/index";
import { WORKBENCH_VIEW_TYPE, WorkbenchView, loadDeferredLeaf, writeOpenMetrics } from "./workbench";
import {
  GANTT_APPLY_SHIFTS_COMMAND_ID,
  GANTT_COMMAND_ID,
  GANTT_VIEW_TYPE,
  GanttView,
  openGantt,
} from "../../features/tasks/gantt/gantt-view";
import {
  BOARD_COMMAND_ID,
  BOARD_VIEW_TYPE,
  BoardView,
  openTaskBoard,
} from "../../features/projects/board/board-view";
import {
  PROJECT_PANEL_COMMAND_ID,
  PROJECT_PANEL_VIEW_TYPE,
  ProjectPanelView,
  detachProjectPanel,
  openProjectPanel,
} from "../../features/projects/panel";
import { TASK_TABLE_VIEW_TYPE } from "../../features/tasks/table/table-view";
import { attachDocs, docsEnabled } from "../../features/docs/doc-schema";
import { registerExportCommand } from "../../features/docs/export-command";
import { DocOutlineView, openDocOutline } from "../../features/docs/doc-view";
import {
  SLIDES_COMMAND_ID,
  SLIDES_COMMAND_NAME,
  SLIDES_VIEW_TYPE,
  SlidesView,
  detachSlides,
  getLastSlidesOpen,
  inspectSlides,
  openSlides,
  setSlidesPage,
  slidesViewState,
} from "../../features/docs/slides-view";
import { EventBus } from "../event-bus/bus";
import {
  SOURCES_COMMAND_ID,
  SOURCES_COMMAND_NAME,
  SOURCES_VIEW_TYPE,
  SourcesView,
  openSourcePanel,
} from "../../features/research/source-panel";
import { compareSnapshots, type SameSourceGate, type SameSourceRow } from "./row-snapshot";

export interface ViewHost {
  app: App;
  settings: SunlightSettings;
  /** `main.ts` 传入的是 Plugin 实例；单测替身可以不实现（可选）。 */
  addCommand?: (command: { id: string; name: string; callback: () => void }) => void;
}

export interface ViewRegistration {
  type: string;
  create: (leaf: WorkspaceLeaf) => ItemView;
}

/**
 * P-33：表格/看板/面板共用同一条 `sunlight:write` 总线。
 *
 * 为什么不是每个视图各建一条：C-04 §2 要求写后「视图层刷新行」；表格在 `attachTaskTable()` 里建总线，
 * 而 `viewRegistrations()` 在它之前调用，所以这里在**视图工厂执行时**（leaf 打开时）惰性取
 * `globalThis.__SL_TASK_TABLE__.bus`。取不到（单测/无表格）时退回一条模块级总线。
 * 这样面板写一次 → 同一条信封同时到达表格/看板/面板，写次数不会被放大。
 */
let fallbackBus: EventBus | null = null;
function sharedTaskBus(): EventBus {
  const scope = window as unknown as Record<string, unknown>;
  const table = scope["__SL_TASK_TABLE__"] as { bus?: EventBus } | undefined;
  if (table !== undefined && table.bus !== undefined) {
    return table.bus;
  }
  if (fallbackBus === null) {
    fallbackBus = new EventBus();
  }
  return fallbackBus;
}

/**
 * P-09 注册 `sunlight-workbench`；P-23 追加 `sunlight-gantt`；P-25 追加 `sunlight-task-board`；
 * P-33 追加 `sunlight-project-panel`（C-02 §1 表外的新 viewType，按 OPEN-20 同类口径记一条契约待办）。
 *
 * 为什么注册放在这里而不是 `main.ts`：`main.ts` 已到 ≤120 行不变量上限，
 * 两张卡都按「若超就把注册挪进 registry.ts 的 viewRegistrations，别硬塞」处理。
 * 命令也一并在这里注册，避免 `main.ts` 再涨行。
 */
export function viewRegistrations(plugin: ViewHost): ViewRegistration[] {
  (window as unknown as Record<string, unknown>).__SL_SAME_SOURCE__ = () => exportSameSource(plugin.app);
  // C-03 §4.4：甘特归 tasks，看板/项目面板归 projects；关闭时不注册视图与命令。
  const plan = planForSettings(plugin.settings);
  if (plan.tasks) {
    plugin.addCommand?.({
      id: GANTT_COMMAND_ID,
      name: "打开甘特",
      callback: () => void openGantt(plugin.app),
    });
    // G6-08 C：命令入口与头部按钮走同一 `requestApplyShifts()`（先二次确认再写库）。
    plugin.addCommand?.({
      id: GANTT_APPLY_SHIFTS_COMMAND_ID,
      name: t("features.tasks.6f0743f5"),
      callback: () => {
        const view = plugin.app.workspace.getLeavesOfType(GANTT_VIEW_TYPE)[0]?.view as unknown as
          | { requestApplyShifts?: () => void }
          | undefined;
        if (typeof view?.requestApplyShifts === "function") {
          view.requestApplyShifts();
          return;
        }
        new Notice(t("features.tasks.705225e5"));
      },
    });
  }
  if (plan.projects) {
    plugin.addCommand?.({
      id: BOARD_COMMAND_ID,
      name: "打开任务看板",
      callback: () => void openTaskBoard(plugin.app),
    });
    plugin.addCommand?.({
      id: PROJECT_PANEL_COMMAND_ID,
      name: "打开项目面板",
      callback: () => void openProjectPanel(plugin.app),
    });
    // P-33 证据入口：CDP 可在渲染进程里按项目名打开面板（不依赖当前活动笔记）。
    (window as unknown as Record<string, unknown>).__SL_PROJECT_PANEL__ = {
      viewType: PROJECT_PANEL_VIEW_TYPE,
      commandId: PROJECT_PANEL_COMMAND_ID,
      open: (project?: string) => openProjectPanel(plugin.app, { project }),
    };
  }
  if (plan.research) {
    plugin.addCommand?.({
      id: SOURCES_COMMAND_ID,
      name: SOURCES_COMMAND_NAME,
      callback: () => void openSourcePanel(plugin.app),
    });
  }
  const registrations: ViewRegistration[] = [
    { type: WORKBENCH_VIEW_TYPE, create: (leaf) => new WorkbenchView(leaf, plugin) },
  ];
  if (plan.research) {
    registrations.push({ type: SOURCES_VIEW_TYPE, create: (leaf) => new SourcesView(leaf) });
  }
  if (plan.tasks) {
    registrations.push({ type: GANTT_VIEW_TYPE, create: (leaf) => new GanttView(leaf, { app: plugin.app, settings: plugin.settings }) });
  }
  if (plan.projects) {
    registrations.push(
      { type: BOARD_VIEW_TYPE, create: (leaf) => new BoardView(leaf, { app: plugin.app, settings: plugin.settings }, sharedTaskBus()) },
      { type: PROJECT_PANEL_VIEW_TYPE, create: (leaf) => new ProjectPanelView(leaf, { app: plugin.app, bus: sharedTaskBus() }) },
    );
  }
  // P-47 装配：`flags.docs=true` 才注册 `sunlight-doc` 视图 + `sunlight:open-doc` 命令；
  // 判定与设置页 docs 段、命令注册共用 `docsEnabled()`（C-03 §4.4 三处同时移除）。
  attachDocs({
    settings: plugin.settings,
    addCommand: (command) => plugin.addCommand?.(command),
    registerView: (type, create) => {
      registrations.push({ type, create: create as unknown as (leaf: WorkspaceLeaf) => ItemView });
    },
    createView: (leaf) => new DocOutlineView(leaf as WorkspaceLeaf),
    open: () => {
      const active = plugin.app.workspace.getActiveFile?.();
      void openDocOutline(plugin.app, active && active.extension === "md" ? active.path : undefined);
    },
  });
  // P-48 装配：`flags.docs=true` 才注册 `sunlight-slides` 视图 + `sunlight:open-slides` 命令。
  // 与 P-47 的 docs 视图/命令同用 `docsEnabled()`（C-03 §4.4 三处同时移除）；viewType 不在
  // C-02 §1 冻结表内，按 OPEN-20/P-33 的既有先例记契约待办（见 QA/P-48/run.log 的 OPEN-44）。
  if (docsEnabled(plugin.settings)) {
    registrations.push({
      type: SLIDES_VIEW_TYPE,
      create: (leaf) => new SlidesView(leaf),
    });
    plugin.addCommand?.({
      id: SLIDES_COMMAND_ID,
      name: SLIDES_COMMAND_NAME,
      callback: () => void openSlides(plugin.app),
    });
    registerExportCommand({
      app: plugin.app,
      addCommand: (command) => plugin.addCommand?.(command),
    });
    // CDP/GUI 证据入口（GUI-BRIDGE 的一部分，不对外承诺）：打开指定文件的幻灯片、翻页、读状态。
    (window as unknown as Record<string, unknown>).__SL_SLIDES__ = {
      viewType: SLIDES_VIEW_TYPE,
      commandId: SLIDES_COMMAND_ID,
      open: (file?: string, page?: number) => openSlides(plugin.app, file, page),
      close: () => detachSlides(plugin.app),
      inspect: () => inspectSlides(plugin.app),
      setPage: (page: number) => setSlidesPage(plugin.app, page),
      viewState: () => slidesViewState(plugin.app),
      lastOpen: () => getLastSlidesOpen(),
    };
  }
  return registrations;
}

/** P-26 · 三视图同源门禁的一次读数：哪些视图开着 + 门禁结果。 */
export interface SameSourceProbe {
  open: Record<string, boolean>;
  gate: SameSourceGate;
}

/**
 * P-26 · 从**已打开的三个视图**各自的内存模型导出一次行快照并过门禁（CDP/证据入口）。
 *
 * 三个视图的 `exportSnapshot()` 都只读内存模型（不重读 vault），所以这里比的是同一时刻的三份事实；
 * 视图没开就记 `open: false`，由门禁按「缺行」判 `exit_code=1`，不猜、不补。
 */
export function exportSameSource(app: App): SameSourceProbe {
  const rowsOf = (viewType: string): { open: boolean; rows: SameSourceRow[] } => {
    for (const leaf of app.workspace.getLeavesOfType(viewType)) {
      const view = leaf.view as unknown as { exportSnapshot?: () => SameSourceRow[] };
      if (typeof view.exportSnapshot === "function") {
        return { open: true, rows: view.exportSnapshot() };
      }
    }
    return { open: false, rows: [] };
  };
  const table = rowsOf(TASK_TABLE_VIEW_TYPE);
  const board = rowsOf(BOARD_VIEW_TYPE);
  const gantt = rowsOf(GANTT_VIEW_TYPE);
  return {
    open: { table: table.open, board: board.open, gantt: gantt.open },
    gate: compareSnapshots([
      { name: "table", rows: table.rows },
      { name: "board", rows: board.rows },
      { name: "gantt", rows: gantt.rows },
    ]),
  };
}

/** A1：点击到视图挂载的耗时由壳内 performance.now() 测量并写 open.json。 */
export async function openWorkbench(plugin: ViewHost): Promise<void> {
  const started = performance.now();
  const leaf = plugin.app.workspace.getLeaf(true);
  await leaf.setViewState({ type: WORKBENCH_VIEW_TYPE, active: true });
  await loadDeferredLeaf(leaf);
  const ms = Math.round((performance.now() - started) * 100) / 100;
  await writeOpenMetrics(plugin.app, {
    card: "P-09",
    ms,
    at: new Date().toISOString(),
    leaf_count: plugin.app.workspace.getLeavesOfType(WORKBENCH_VIEW_TYPE).length,
  });
}

/** 卸载/禁用时反注册：先判 leaf.view 存活，DOM 被外部删掉也不抛错（A6 边界行）。 */
export function detachViews(plugin: ViewHost): void {
  for (const type of [WORKBENCH_VIEW_TYPE, BOARD_VIEW_TYPE]) {
    const leaves = plugin.app.workspace.getLeavesOfType(type);
    if (leaves.length > 0 && leaves.some((leaf) => leaf.view !== null)) {
      plugin.app.workspace.detachLeavesOfType(type);
    }
  }
  plugin.app.workspace.detachLeavesOfType(GANTT_VIEW_TYPE);
  // N2：来源面板 leaf 走同一卸载入口。
  plugin.app.workspace.detachLeavesOfType(SOURCES_VIEW_TYPE);
  // P-33：项目面板的 leaf 由本视图自己的 detach 入口统一关闭（C-02 §2.6 onunload 反注册）。
  detachProjectPanel(plugin.app);
  // P-48：幻灯片 leaf 走同一卸载入口（视图 onunload 里还会清 rAF/监听）。
  detachSlides(plugin.app);
}
