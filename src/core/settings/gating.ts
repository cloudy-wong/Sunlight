// Sunlight · C-03 §4.4：域 flag 的单一判定入口
//
// 背景：命令/视图/后台钩子在 `onload()` 里物理注册，Obsidian 的 `addCommand()` /
// `registerView()` 没有反注册 API；所以「关闭 flag 时三处同时移除」只能拆成两步：
//   ① 装配层按 `planFor(settings)` 决定这次要不要注册（本次修复的 8 个未门控域）；
//   ② 设置页改动 flag 后提示「重载插件生效」，重载时 ① 重新按新 flag 计算。
// 本模块是纯函数，单测不需要 Obsidian 运行时。

import type { DomainFlag, SunlightSettings } from "./schema";

/** 会在 `onload()` 里注册命令/视图/后台钩子的域；任一变化都需要重载插件才能物理生效。 */
export const RUNTIME_GATED_FLAGS: readonly DomainFlag[] = [
  "tasks",
  "basesQuery",
  "capture",
  "journal",
  "projects",
  "automation",
  "library",
  "research",
  "docs",
  "lifeOs",
  "crm",
  "webclip",
  "pdfAnnot",
  "canvasRoom",
];

export interface RegistrationPlan {
  /** 工作台永远注册（它是所有域的总览入口，不占 flag）。 */
  readonly workbench: true;
  readonly tasks: boolean;
  readonly basesQuery: boolean;
  readonly capture: boolean;
  readonly journal: boolean;
  readonly projects: boolean;
  readonly automation: boolean;
  readonly library: boolean;
  readonly research: boolean;
  readonly docs: boolean;
  readonly lifeOs: boolean;
  readonly crm: boolean;
  readonly webclip: boolean;
  readonly pdfAnnot: boolean;
  readonly canvasRoom: boolean;
}

export interface FlagHost {
  readonly flags: Record<DomainFlag, boolean>;
}

export function flagEnabled(settings: FlagHost | null | undefined, flag: DomainFlag): boolean {
  return settings?.flags?.[flag] === true;
}

/**
 * 一次算出本次 `onload()` 要装配哪些域。
 * 未识别的值一律当关闭（与 `migrate.ts` 的布尔归一化一致），避免半开状态。
 */
export function planFor(settings: FlagHost | null | undefined): RegistrationPlan {
  const on = (flag: DomainFlag): boolean => flagEnabled(settings, flag);
  return {
    workbench: true,
    tasks: on("tasks"),
    basesQuery: on("basesQuery"),
    capture: on("capture"),
    journal: on("journal"),
    projects: on("projects"),
    automation: on("automation"),
    library: on("library"),
    research: on("research"),
    docs: on("docs"),
    lifeOs: on("lifeOs"),
    crm: on("crm"),
    webclip: on("webclip"),
    pdfAnnot: on("pdfAnnot"),
    canvasRoom: on("canvasRoom"),
  };
}

/** 本次 flag 变化里哪些需要重载插件才生效（返回稳定顺序，便于提示文案与断言）。 */
export function reloadRequiredFlags(
  previous: Record<DomainFlag, boolean>,
  next: Record<DomainFlag, boolean>,
): DomainFlag[] {
  return RUNTIME_GATED_FLAGS.filter((flag) => previous[flag] !== next[flag]);
}

/** 从完整设置里读 flag（`main.ts` 只传 settings，避免每个调用点各写一遍解构）。 */
export function planForSettings(settings: SunlightSettings): RegistrationPlan {
  return planFor(settings);
}
