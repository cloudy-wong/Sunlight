import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { DOMAIN_FLAGS, type DomainFlag, type SunlightSettings } from "../../src/core/settings/schema";
import { createDefaultSettings } from "../../src/core/settings/schema";
import {
  CAPABILITIES,
  CAPABILITY_CONTEXT_KEYS,
  capabilityById,
  capabilityEnabled,
  capabilityLabelKey,
  capabilitiesForDomain,
  contextSatisfied,
  disabledDomains,
  enabledCapabilityDomains,
  evaluateCapability,
  evaluateEnabledCapabilities,
  probeCapabilityContext,
  summarizeCapabilityStates,
  type CapabilityContextProbe,
} from "../../src/core/view-kit/capabilities";

/** T01 运行清单（37 条 `sunlight:*` 命令），去前缀；工作台必须直达除自身外的全部命令。 */
const RUNTIME_COMMANDS = [
  "apply-gantt-shifts",
  "batch-source-notes",
  "capture-clipboard",
  "capture-import",
  "capture-uri",
  "clip-clipboard",
  "clipboard-diagnose",
  "create-control-room",
  "export-pdf-annotated-copy",
  "export-static-doc",
  "import-oura",
  "log-sleep",
  "new-ledger-entry",
  "new-project",
  "new-task",
  "open-doc",
  "open-followup",
  "open-gantt",
  "open-journal",
  "open-journal-month",
  "open-journal-week",
  "open-journal-year",
  "open-library",
  "open-lifeos",
  "open-outline",
  "open-pdf-annotations",
  "open-project-panel",
  "open-slides",
  "open-sources",
  "open-task-board",
  "open-task-table",
  "open-webclip",
  "open-workbench",
  "run-query",
  "set-budget",
  "update-reference-block",
  "writeback-journal",
];

function allOn(): SunlightSettings {
  const settings = createDefaultSettings();
  for (const flag of DOMAIN_FLAGS) {
    settings.flags[flag] = true;
  }
  return settings;
}

function probe(partial: Partial<CapabilityContextProbe> = {}): CapabilityContextProbe {
  return { activeFile: null, ganttOpen: false, clipboardText: null, ...partial };
}

test("能力注册表覆盖除 open-workbench 外的全部 37 条运行命令，id 唯一且每项可执行", () => {
  const ids = CAPABILITIES.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, "能力 id 必须唯一");
  const commandIds = CAPABILITIES.map((item) => item.commandId).filter((id): id is string => id !== null);
  assert.equal(new Set(commandIds).size, commandIds.length, "同一命令不能挂两个入口");
  const expected = new Set(RUNTIME_COMMANDS.filter((id) => id !== "open-workbench"));
  assert.deepEqual(new Set(commandIds), expected);
  // 除命令外仅有 automation 作用域面板（沿用既有 runDomainAction，不造第二套打开逻辑）。
  const scoped = CAPABILITIES.filter((item) => item.commandId === null);
  assert.deepEqual(scoped.map((item) => item.id), ["automation.panel"]);
  assert.equal(scoped[0].scope, "automation");
  // 任何能力都有命令或作用域，不存在死入口。
  for (const item of CAPABILITIES) {
    assert.ok(item.commandId !== null || item.scope !== undefined, `${item.id} 必须可执行`);
  }
});

test("每个域都有直达能力；禁用域只来自 flags=false 且不产出能力", () => {
  const settings = createDefaultSettings();
  for (const flag of DOMAIN_FLAGS) {
    assert.ok(CAPABILITIES.some((item) => item.flag === flag), `域 ${flag} 缺少直达入口`);
  }
  for (const flag of DOMAIN_FLAGS.slice(0, 7)) {
    assert.ok(capabilitiesForDomain(settings, flag).length > 0, `默认开启域 ${flag} 应有入口`);
  }
  // 默认 7 开 7 关
  const enabled = enabledCapabilityDomains(settings);
  assert.equal(enabled.length, 7);
  assert.deepEqual(
    enabled.map((group) => group.flag),
    DOMAIN_FLAGS.slice(0, 7),
  );
  assert.deepEqual(disabledDomains(settings), DOMAIN_FLAGS.slice(7));
  for (const flag of DOMAIN_FLAGS.slice(7)) {
    assert.equal(capabilitiesForDomain(settings, flag).length, 0);
  }
  // 全开：14 个域 37 个入口
  const full = allOn();
  assert.equal(enabledCapabilityDomains(full).length, 14);
  assert.equal(evaluateEnabledCapabilities(full, probe()).length, 37);
});

test("上下文判定与命令实际读取的状态同口径：活动 Markdown/PDF、甘特打开、剪贴板", () => {
  const md = { path: "Notes/a.md", extension: "md" };
  const pdf = { path: "Papers/p.pdf", extension: "pdf" };
  assert.equal(contextSatisfied("none", probe()), true);
  assert.equal(contextSatisfied("active-markdown", probe()), false);
  assert.equal(contextSatisfied("active-markdown", probe({ activeFile: md })), true);
  assert.equal(contextSatisfied("active-markdown", probe({ activeFile: pdf })), false);
  assert.equal(contextSatisfied("active-pdf", probe({ activeFile: pdf })), true);
  assert.equal(contextSatisfied("active-pdf", probe({ activeFile: md })), false);
  // 没有 extension 字段时按路径后缀判定
  assert.equal(contextSatisfied("active-markdown", probe({ activeFile: { path: "Notes/b.MD" } })), true);
  assert.equal(contextSatisfied("gantt-open", probe()), false);
  assert.equal(contextSatisfied("gantt-open", probe({ ganttOpen: true })), true);
  assert.equal(contextSatisfied("clipboard", probe({ clipboardText: false })), false);
  assert.equal(contextSatisfied("clipboard", probe({ clipboardText: true })), true);
  // 无法探测（null）时不误禁用，由命令执行时给出真实反馈
  assert.equal(contextSatisfied("clipboard", probe({ clipboardText: null })), true);
});

test("条件态给出可读条件与前置入口：应用甘特顺延需先打开甘特；活动笔记类需先打开笔记", () => {
  const shifts = capabilityById("tasks.apply-shifts");
  assert.ok(shifts);
  const closed = evaluateCapability(shifts, probe());
  assert.equal(closed.available, false);
  assert.equal(closed.conditionKey, CAPABILITY_CONTEXT_KEYS["gantt-open"]);
  assert.equal(closed.prepare, "tasks.gantt");
  const open = evaluateCapability(shifts, probe({ ganttOpen: true }));
  assert.equal(open.available, true);
  assert.equal(open.conditionKey, null);
  assert.equal(open.prepare, null);

  const runQuery = capabilityById("bases.run-query");
  const outline = capabilityById("research.outline");
  const reference = capabilityById("research.reference");
  const exportDoc = capabilityById("docs.export");
  const pdfExport = capabilityById("pdf.export");
  const controlRoom = capabilityById("canvas.control-room");
  assert.ok(runQuery && outline && reference && exportDoc && pdfExport && controlRoom);
  assert.equal(evaluateCapability(runQuery, probe()).conditionKey, "core.capability.condition.queryBlock");
  assert.equal(evaluateCapability(outline, probe()).conditionKey, "core.capability.condition.outline");
  assert.equal(evaluateCapability(reference, probe()).conditionKey, "core.capability.condition.reference");
  assert.equal(evaluateCapability(exportDoc, probe()).conditionKey, "core.capability.condition.exportDoc");
  assert.equal(evaluateCapability(pdfExport, probe()).conditionKey, "core.capability.condition.pdfExport");
  assert.equal(evaluateCapability(controlRoom, probe()).conditionKey, "core.capability.condition.controlRoom");

  const md = { path: "Notes/a.md", extension: "md" };
  assert.deepEqual(
    [runQuery, outline, reference, exportDoc, controlRoom]
      .map((def) => evaluateCapability(def, probe({ activeFile: md })).available),
    [true, true, true, true, true],
  );
  // PDF 导出需要 PDF 而不是 Markdown
  assert.equal(evaluateCapability(pdfExport, probe({ activeFile: md })).available, false);
  assert.equal(
    evaluateCapability(pdfExport, probe({ activeFile: { path: "Papers/p.pdf", extension: "pdf" } })).available,
    true,
  );
  // 未启用域即使上下文满足也不能被当作可用
  const off = createDefaultSettings();
  assert.equal(capabilityEnabled(off, { flag: "docs" }), false);
  const states = evaluateEnabledCapabilities(allOn(), probe({ activeFile: md, ganttOpen: true }));
  const summary = summarizeCapabilityStates(states);
  assert.equal(summary.total, 37);
  // 全开 + md + 甘特：无上下文/活动笔记/甘特类均可用；只有 clipboard 类在未知时也可用，PDF 类不可用
  // 不可用：pdf.export（需要 PDF），另 capture.uri/clipboard 与 webclip.clip 在 clipboard=null 时可用。
  assert.equal(summary.conditional, 1);
  assert.equal(summary.available, 36);
});

test("prepare 指向存在的无上下文入口，避免条件项互锁", () => {
  for (const item of CAPABILITIES) {
    if (item.prepare === undefined) {
      continue;
    }
    const target = capabilityById(item.prepare);
    assert.ok(target, `${item.id} 的 prepare=${item.prepare} 必须存在`);
    assert.equal(target?.context, "none", `${item.id} 的前置入口必须无上下文`);
    assert.equal(target?.flag, item.flag, `${item.id} 的前置入口应在同域内可用`);
    assert.ok(target?.commandId !== null, `${item.id} 的前置入口必须是命令`);
  }
});

test("probeCapabilityContext 只读读取活动文件与甘特 leaf，不修改数据", () => {
  let active: { path: string; extension: string } | null = { path: "Journal/2026-12-22.md", extension: "md" };
  let ganttLeaves = 0;
  const fakeApp = {
    workspace: {
      getActiveFile: () => active,
      getLeavesOfType: (type: string) => (type === "sunlight-gantt" ? new Array(ganttLeaves) : []),
    },
  } as unknown as Parameters<typeof probeCapabilityContext>[0];
  const first = probeCapabilityContext(fakeApp);
  assert.deepEqual(first.activeFile, { path: "Journal/2026-12-22.md", extension: "md" });
  assert.equal(first.ganttOpen, false);
  active = null;
  ganttLeaves = 2;
  const second = probeCapabilityContext(fakeApp);
  assert.equal(second.activeFile, null);
  assert.equal(second.ganttOpen, true);
});

test("能力标签与条件/状态文案在 zh-CN 与 en 两份语言包中都存在", () => {
  const zh = JSON.parse(readFileSync(resolve(process.cwd(), "src/core/i18n/zh-CN.json"), "utf8")) as Record<string, string>;
  const en = JSON.parse(readFileSync(resolve(process.cwd(), "src/core/i18n/en.json"), "utf8")) as Record<string, string>;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), "两份语言包键集合应一致");
  const keys = new Set<string>([
    "core.capability.sectionLabel",
    "core.capability.sectionMeta",
    "core.capability.summary",
    "core.capability.hint",
    "core.capability.kind.open",
    "core.capability.kind.action",
    "core.capability.kind.context",
    "core.capability.prepare",
    "core.capability.disabled.title",
    "core.capability.disabled.desc",
    "core.capability.disabled.badge",
    "core.capability.openSettings",
    "core.capability.openSettingsFor",
    "core.capability.settingsOpened",
    "core.capability.settingsUnavailable",
    "core.capability.executed",
    "core.capability.unavailable",
    "core.capability.failed",
    "core.capability.domainOff",
    ...Object.values(CAPABILITY_CONTEXT_KEYS),
  ]);
  for (const key of keys) {
    assert.equal(typeof zh[key], "string", `缺少 zh-CN 文案：${key}`);
    assert.equal(typeof en[key], "string", `缺少 en 文案：${key}`);
  }
  for (const item of CAPABILITIES) {
    const key = capabilityLabelKey(item);
    assert.ok((zh[key] ?? "").length > 0, `缺少 zh-CN 能力标签：${key}`);
    assert.ok((en[key] ?? "").length > 0, `缺少 en 能力标签：${key}`);
    if (item.conditionKey !== undefined) {
      assert.ok((zh[item.conditionKey] ?? "").length > 0, `缺少 zh-CN 条件文案：${item.conditionKey}`);
      assert.ok((en[item.conditionKey] ?? "").length > 0, `缺少 en 条件文案：${item.conditionKey}`);
    }
  }
});

test("默认设置的入口总数与条件态数量可复现（证据核对基准）", () => {
  const settings = createDefaultSettings();
  // 默认：tasks/basesQuery/capture/journal/projects/automation/library 7 域开启
  const states = evaluateEnabledCapabilities(settings, probe());
  const summary = summarizeCapabilityStates(states);
  // 默认开启能力：tasks 4 + basesQuery 1 + capture 4 + journal 5 + projects 3 + automation 1 + library 1 = 19
  assert.equal(summary.total, 19);
  // 无活动笔记、无甘特：条件项 = tasks.apply-shifts + bases.run-query = 2
  assert.equal(summary.conditional, 2);
  assert.equal(summary.available, 17);
  // clipboard 探测为 null 时 capture.uri/capture.clipboard 视为可用；明确为空时也进入条件态
  const emptyClipboard = evaluateEnabledCapabilities(settings, probe({ clipboardText: false }));
  assert.equal(summarizeCapabilityStates(emptyClipboard).conditional, 4);
  // 域关闭后其能力完全消失
  const off = createDefaultSettings();
  (off.flags as Record<DomainFlag, boolean>).library = false;
  const offStates = evaluateEnabledCapabilities(off, probe());
  assert.equal(offStates.some((state) => state.def.id === "library.open"), false);
});
