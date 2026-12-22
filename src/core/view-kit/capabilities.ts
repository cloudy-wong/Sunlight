/**
 * Sunlight · 工作台能力注册表（T30 / R-WB-01）
 *
 * 单一来源：工作台页面上出现的每一个直达入口都来自这里；每一项都指向
 * 一条**已注册的真实命令**（`app.commands.executeCommandById`）或既有
 * `runDomainAction` 作用域工作台动作，不复制第二套打开逻辑。
 *
 * - 只列「用户可主动打开/执行」的能力；`open-workbench` 自身不列（已在工作台）。
 * - `context` 表示命令对当前编辑上下文的依赖；不满足时工作台禁用按钮并显示
 *   可读条件（`conditionKey`），必要时给 `prepare` 指向同页可用的前置入口
 *   （如「应用甘特顺延」→ 先打开「甘特图」）。
 * - 域未启用（flag=false）时其命令不会注册，工作台只显示未启用说明与去设置
 *   的路径，不渲染可点击按钮（避免死卡片）。
 */
import { Platform, type App } from "obsidian";
import { DOMAIN_FLAGS, type DomainFlag, type SunlightSettings } from "../settings/schema";

export type CapabilityKind = "open" | "action" | "context";

export type CapabilityContextKind = "none" | "clipboard" | "active-markdown" | "active-pdf" | "gantt-open";

export interface CapabilityDef {
  /** 稳定能力 id（`<domain>.<name>`），DOM `data-capability-id` 同值。 */
  readonly id: string;
  readonly flag: DomainFlag;
  readonly kind: CapabilityKind;
  /** 平台命令 id（不含 `sunlight:` 前缀）；作用域工作台动作为 null。 */
  readonly commandId: string | null;
  /** 无命令的既有动作：走 `runDomainAction(app, scope)`（当前仅 automation 面板）。 */
  readonly scope?: DomainFlag;
  readonly context: CapabilityContextKind;
  /** 覆盖默认上下文条件文案键（更精确地说明需要什么上下文）。 */
  readonly conditionKey?: string;
  /** 条件不满足时可点的前置能力 id（须为同页无上下文入口）。 */
  readonly prepare?: string;
}

/**
 * 与 `docs/TASK-DAG.md` / T01 运行清单（37 条 `sunlight:*` 命令）对齐：
 * 覆盖除 `open-workbench` 外的 36 条命令 + automation 作用域面板（无命令，沿既有卡片逻辑）。
 * 顺序即同一域内的展示顺序：先打开类，再动作/上下文类。
 */
export const CAPABILITIES: readonly CapabilityDef[] = [
  // tasks
  { id: "tasks.table", flag: "tasks", kind: "open", commandId: "open-task-table", context: "none" },
  { id: "tasks.gantt", flag: "tasks", kind: "open", commandId: "open-gantt", context: "none" },
  { id: "tasks.new-task", flag: "tasks", kind: "action", commandId: "new-task", context: "none" },
  {
    id: "tasks.apply-shifts",
    flag: "tasks",
    kind: "context",
    commandId: "apply-gantt-shifts",
    context: "gantt-open",
    prepare: "tasks.gantt",
  },
  // projects
  { id: "projects.panel", flag: "projects", kind: "open", commandId: "open-project-panel", context: "none" },
  { id: "projects.board", flag: "projects", kind: "open", commandId: "open-task-board", context: "none" },
  { id: "projects.new-project", flag: "projects", kind: "action", commandId: "new-project", context: "none" },
  // journal
  { id: "journal.today", flag: "journal", kind: "open", commandId: "open-journal", context: "none" },
  { id: "journal.week", flag: "journal", kind: "open", commandId: "open-journal-week", context: "none" },
  { id: "journal.month", flag: "journal", kind: "open", commandId: "open-journal-month", context: "none" },
  { id: "journal.year", flag: "journal", kind: "open", commandId: "open-journal-year", context: "none" },
  { id: "journal.writeback", flag: "journal", kind: "action", commandId: "writeback-journal", context: "none" },
  // capture
  {
    id: "capture.uri",
    flag: "capture",
    kind: "context",
    commandId: "capture-uri",
    context: "clipboard",
  },
  {
    id: "capture.clipboard",
    flag: "capture",
    kind: "context",
    commandId: "capture-clipboard",
    context: "clipboard",
  },
  { id: "capture.import", flag: "capture", kind: "action", commandId: "capture-import", context: "none" },
  { id: "capture.diagnose", flag: "capture", kind: "action", commandId: "clipboard-diagnose", context: "none" },
  // basesQuery
  {
    id: "bases.run-query",
    flag: "basesQuery",
    kind: "context",
    commandId: "run-query",
    context: "active-markdown",
    conditionKey: "core.capability.condition.queryBlock",
  },
  // automation（无命令：既有作用域工作台动作）
  { id: "automation.panel", flag: "automation", kind: "open", commandId: null, scope: "automation", context: "none" },
  // library
  { id: "library.open", flag: "library", kind: "open", commandId: "open-library", context: "none" },
  // research
  { id: "research.sources", flag: "research", kind: "open", commandId: "open-sources", context: "none" },
  {
    id: "research.outline",
    flag: "research",
    kind: "context",
    commandId: "open-outline",
    context: "active-markdown",
    conditionKey: "core.capability.condition.outline",
  },
  {
    id: "research.reference",
    flag: "research",
    kind: "context",
    commandId: "update-reference-block",
    context: "active-markdown",
    conditionKey: "core.capability.condition.reference",
  },
  // docs
  { id: "docs.outline", flag: "docs", kind: "open", commandId: "open-doc", context: "none" },
  { id: "docs.slides", flag: "docs", kind: "open", commandId: "open-slides", context: "none" },
  {
    id: "docs.export",
    flag: "docs",
    kind: "context",
    commandId: "export-static-doc",
    context: "active-markdown",
    conditionKey: "core.capability.condition.exportDoc",
  },
  // lifeOs
  { id: "lifeos.open", flag: "lifeOs", kind: "open", commandId: "open-lifeos", context: "none" },
  { id: "lifeos.sleep", flag: "lifeOs", kind: "action", commandId: "log-sleep", context: "none" },
  { id: "lifeos.ledger", flag: "lifeOs", kind: "action", commandId: "new-ledger-entry", context: "none" },
  { id: "lifeos.budget", flag: "lifeOs", kind: "action", commandId: "set-budget", context: "none" },
  { id: "lifeos.oura", flag: "lifeOs", kind: "action", commandId: "import-oura", context: "none" },
  // crm
  { id: "crm.followup", flag: "crm", kind: "open", commandId: "open-followup", context: "none" },
  // webclip
  { id: "webclip.open", flag: "webclip", kind: "open", commandId: "open-webclip", context: "none" },
  {
    id: "webclip.clip",
    flag: "webclip",
    kind: "context",
    commandId: "clip-clipboard",
    context: "clipboard",
  },
  // pdfAnnot
  { id: "pdf.open", flag: "pdfAnnot", kind: "open", commandId: "open-pdf-annotations", context: "none" },
  { id: "pdf.batch", flag: "pdfAnnot", kind: "action", commandId: "batch-source-notes", context: "none" },
  {
    id: "pdf.export",
    flag: "pdfAnnot",
    kind: "context",
    commandId: "export-pdf-annotated-copy",
    context: "active-pdf",
    conditionKey: "core.capability.condition.pdfExport",
  },
  // canvasRoom
  {
    id: "canvas.control-room",
    flag: "canvasRoom",
    kind: "context",
    commandId: "create-control-room",
    context: "active-markdown",
    conditionKey: "core.capability.condition.controlRoom",
  },
];

const CAPABILITY_BY_ID: ReadonlyMap<string, CapabilityDef> = new Map(
  CAPABILITIES.map((capability) => [capability.id, capability] as const),
);

export function capabilityById(id: string): CapabilityDef | undefined {
  return CAPABILITY_BY_ID.get(id);
}

/** 默认上下文条件文案键（能力可覆盖）。 */
export const CAPABILITY_CONTEXT_KEYS: Record<Exclude<CapabilityContextKind, "none">, string> = {
  clipboard: "core.capability.condition.clipboard",
  "active-markdown": "core.capability.condition.activeMarkdown",
  "active-pdf": "core.capability.condition.activePdf",
  "gantt-open": "core.capability.condition.ganttOpen",
};

/** 能力标签键（i18n `core.capability.<id>.label`）。 */
export function capabilityLabelKey(def: Pick<CapabilityDef, "id">): string {
  return `core.capability.${def.id}.label`;
}

/** 该能力在具体域设置下是否启用（域 flag 开）。 */
export function capabilityEnabled(
  settings: Pick<SunlightSettings, "flags">,
  def: Pick<CapabilityDef, "flag">,
): boolean {
  return settings.flags[def.flag] === true;
}

/** 某域内已启用的直达能力（按注册顺序）。 */
export function capabilitiesForDomain(
  settings: Pick<SunlightSettings, "flags">,
  flag: DomainFlag,
): CapabilityDef[] {
  if (settings.flags[flag] !== true) {
    return [];
  }
  return CAPABILITIES.filter((capability) => capability.flag === flag);
}

/** 已启用域分组（顺序与 DOMAIN_FLAGS 一致；域无任何能力时也不会出现）。 */
export interface CapabilityDomain {
  readonly flag: DomainFlag;
  readonly capabilities: readonly CapabilityDef[];
}

export function enabledCapabilityDomains(
  settings: Pick<SunlightSettings, "flags">,
): CapabilityDomain[] {
  const domains: CapabilityDomain[] = [];
  for (const flag of DOMAIN_FLAGS) {
    const capabilities = capabilitiesForDomain(settings, flag);
    if (capabilities.length > 0) {
      domains.push({ flag, capabilities });
    }
  }
  return domains;
}

export function disabledDomains(settings: Pick<SunlightSettings, "flags">): DomainFlag[] {
  return DOMAIN_FLAGS.filter((flag) => settings.flags[flag] !== true);
}

/** 上下文探针：与各命令实际读取的状态同口径（activeFile = workspace.getActiveFile）。 */
export interface CapabilityContextProbe {
  readonly activeFile: { path: string; extension?: string } | null;
  readonly ganttOpen: boolean;
  /** true=剪贴板有文本；false=明确为空；null=无法同步探测（视为可用，由执行时给出反馈）。 */
  readonly clipboardText: boolean | null;
}

export interface CapabilityState {
  readonly def: CapabilityDef;
  /** 域已启用且当前上下文满足（可以点击执行）。 */
  readonly available: boolean;
  /** 不满足时的条件文案键（可用时为 null）。 */
  readonly conditionKey: string | null;
  /** 可点的前置能力 id（可用时为 null）。 */
  readonly prepare: string | null;
}

function fileExtension(file: { path: string; extension?: string }): string {
  if (typeof file.extension === "string" && file.extension.length > 0) {
    return file.extension.toLowerCase();
  }
  const index = file.path.lastIndexOf(".");
  return index < 0 ? "" : file.path.slice(index + 1).toLowerCase();
}

/** 只判定上下文是否满足（与域 flag 无关）。 */
export function contextSatisfied(context: CapabilityContextKind, probe: CapabilityContextProbe): boolean {
  switch (context) {
    case "none":
      return true;
    case "clipboard":
      return probe.clipboardText !== false;
    case "gantt-open":
      return probe.ganttOpen;
    case "active-markdown": {
      const file = probe.activeFile;
      return file !== null && fileExtension(file) === "md";
    }
    case "active-pdf": {
      const file = probe.activeFile;
      return file !== null && fileExtension(file) === "pdf";
    }
    default:
      return false;
  }
}

export function conditionKeyFor(def: Pick<CapabilityDef, "context" | "conditionKey">): string | null {
  if (def.context === "none") {
    return null;
  }
  if (typeof def.conditionKey === "string" && def.conditionKey.length > 0) {
    return def.conditionKey;
  }
  return CAPABILITY_CONTEXT_KEYS[def.context];
}

export function evaluateCapability(def: CapabilityDef, probe: CapabilityContextProbe): CapabilityState {
  const satisfied = contextSatisfied(def.context, probe);
  return {
    def,
    available: satisfied,
    conditionKey: satisfied ? null : conditionKeyFor(def),
    prepare: satisfied ? null : def.prepare ?? null,
  };
}

/** 汇总一组能力的可用/条件数量（用于页头摘要与证据核对）。 */
export function summarizeCapabilityStates(states: readonly CapabilityState[]): {
  total: number;
  available: number;
  conditional: number;
} {
  let available = 0;
  for (const state of states) {
    if (state.available) {
      available += 1;
    }
  }
  return { total: states.length, available, conditional: states.length - available };
}

/**
 * 从运行中的 Obsidian 读取上下文探针（只读，不修改任何数据）。
 * `activeFile` 与 `run-query` / `open-outline` 等命令使用同一个
 * `workspace.getActiveFile()`，因此界面禁用状态与点击后的真实结果一致。
 */
export function probeCapabilityContext(app: App, clipboardText: boolean | null = null): CapabilityContextProbe {
  let activeFile: { path: string; extension?: string } | null = null;
  try {
    const file = app.workspace?.getActiveFile?.() ?? null;
    if (file !== null && typeof file.path === "string") {
      activeFile = { path: file.path, extension: file.extension };
    }
  } catch {
    activeFile = null;
  }
  let ganttOpen = false;
  try {
    ganttOpen = (app.workspace?.getLeavesOfType?.("sunlight-gantt")?.length ?? 0) > 0;
  } catch {
    ganttOpen = false;
  }
  return { activeFile, ganttOpen, clipboardText };
}

/**
 * 异步读取剪贴板是否有文本（`navigator.clipboard.readText`，Obsidian 渲染进程可用且不触发
 * Electron 的同步剪贴板弃用警告）。读取失败/无 API 时返回 null（视为未知，不误禁用按钮）。
 * 移动端与 capture 命令同口径：视为可能可用，由执行时给出真实原因。
 */
export async function probeClipboardTextAsync(): Promise<boolean | null> {
  try {
    if (Platform?.isMobile === true) {
      return true;
    }
  } catch {
    // 忽略
  }
  try {
    const holder = globalThis as unknown as {
      navigator?: { clipboard?: { readText?: () => Promise<string> } };
    };
    const readText = holder.navigator?.clipboard?.readText;
    if (typeof readText === "function") {
      const text = await readText.call(holder.navigator?.clipboard);
      if (typeof text === "string") {
        return text.trim().length > 0;
      }
    }
  } catch {
    // 权限/非聚焦/无 API：未知
  }
  return null;
}

/** 当前启用域下所有能力的求值状态（工作台渲染/证据核对共用）。 */
export function evaluateEnabledCapabilities(
  settings: Pick<SunlightSettings, "flags">,
  probe: CapabilityContextProbe,
): CapabilityState[] {
  return CAPABILITIES.filter((capability) => capabilityEnabled(settings, capability)).map((capability) =>
    evaluateCapability(capability, probe),
  );
}
