import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultEnumCatalog } from "../../src/core/enums";
import {
  addValue,
  adoptValue,
  countInUseValues,
  moveValue,
  removeImpactText,
  removeValue,
  resetAll,
  resetImpactText,
  setDisplayMode,
  updateLabel,
  updateSymbol,
} from "../../src/features/tasks/enums/model";

test("新增/采用未知值：校验空值/重复/空枚举，未知在用值可加入配置", () => {
  const base = createDefaultEnumCatalog();
  const added = addValue(base, "status", { value: "review", label: "待评审" });
  assert.equal(added.error, null);
  assert.equal(added.catalog.getValue("status", "review")?.label, "待评审");
  assert.deepEqual(added.catalog.getValue("status", "review")?.symbols, { text: "待评审", custom: "review" });

  const empty = addValue(base, "status", { value: "   " });
  assert.equal(empty.error, "枚举值不能为空");
  assert.equal(empty.catalog, base);

  const dup = addValue(base, "status", { value: "todo", label: "重复" });
  assert.equal(dup.code, "DUPLICATE_VALUE");
  assert.equal(dup.catalog, base);

  const adopted = adoptValue(base, "status", "paused");
  assert.equal(adopted.error, null);
  assert.equal(adopted.catalog.getValue("status", "paused")?.label, "paused");
});

test("修改标签/符号与切换显示模式只改配置；非法输入返回错误且目录不变", () => {
  const base = createDefaultEnumCatalog();
  const renamed = updateLabel(base, "status", "doing", "进行时");
  assert.equal(renamed.error, null);
  assert.equal(renamed.catalog.getValue("status", "doing")?.label, "进行时");
  assert.equal(updateLabel(base, "status", "doing", "  ").code, "INVALID_VALUE_LABEL");

  const sym = updateSymbol(base, "priority", "P0", "custom", "!!!");
  assert.equal(sym.error, null);
  assert.equal(sym.catalog.getValue("priority", "P0")?.symbols?.custom, "!!!");

  const mode = setDisplayMode(base, "status", "emoji");
  assert.equal(mode.error, null);
  assert.equal(mode.catalog.get("status")?.displayMode, "emoji");
  assert.equal(setDisplayMode(base, "status", "bogus").code, "INVALID_DISPLAY_MODE");
  assert.equal(setDisplayMode(base, "status", "bogus").catalog, base);
});

test("调序与删除：边界/未知值安全；不能删除最后一个值；删除只改配置", () => {
  const base = createDefaultEnumCatalog();
  const moved = moveValue(base, "status", "done", -1);
  assert.equal(moved.error, null);
  assert.deepEqual(moved.catalog.get("status")?.values.map((v) => v.value), ["todo", "doing", "done", "blocked", "cancelled"]);
  assert.equal(moveValue(base, "status", "done", 1).error, null);
  assert.equal(moveValue(base, "status", "todo", -1).error, null);
  assert.equal(moveValue(base, "status", "todo", -1).catalog, base);

  const removed = removeValue(base, "status", "cancelled");
  assert.equal(removed.error, null);
  assert.equal(removed.catalog.getValue("status", "cancelled"), undefined);
  assert.equal(removeValue(base, "status", "ghost").code, "UNKNOWN_VALUE");
  // 原始值越少越不能删空
  let cur = base;
  for (const v of ["todo", "doing", "blocked", "done"]) {
    const r = removeValue(cur, "status", v);
    assert.equal(r.error, null);
    cur = r.catalog;
  }
  const last = removeValue(cur, "status", "cancelled");
  assert.equal(last.code, "EMPTY_VALUES");
  assert.equal(last.catalog, cur);
});

test("重置：恢复默认配置且与任务数据无关；幂等", () => {
  const base = createDefaultEnumCatalog();
  let cur = addValue(base, "status", { value: "paused", label: "暂停" }).catalog;
  cur = setDisplayMode(cur, "priority", "icon").catalog;
  cur = removeValue(cur, "status", "cancelled").catalog;
  const reset = resetAll(cur);
  assert.equal(reset.error, null);
  assert.deepEqual(reset.catalog.snapshot(), base.snapshot());
  assert.deepEqual(resetAll(cur).catalog.snapshot(), reset.catalog.snapshot());
});

test("在用值统计与影响说明：计数准确、删除/重置说明含原值保留", () => {
  const rows = [
    { status: "doing", priority: "P1" },
    { status: "doing", priority: "P0" },
    { status: "paused", priority: "P9" },
    { status: "", priority: undefined },
    { status: null },
  ];
  const counts = countInUseValues(rows, "status");
  assert.equal(counts.get("doing"), 2);
  assert.equal(counts.get("paused"), 1);
  assert.equal(counts.has(""), false);
  assert.equal(countInUseValues(rows, "priority").get("P9"), 1);

  const base = createDefaultEnumCatalog();
  const removeText = removeImpactText(base, "status", "paused", 3);
  assert.match(removeText, /paused/);
  assert.match(removeText, /3 个任务/);
  assert.match(removeText, /不会被改写或删除/);

  let custom = adoptValue(base, "status", "paused").catalog;
  custom = setDisplayMode(custom, "priority", "emoji").catalog;
  const resetText = resetImpactText(custom, { status: counts, priority: new Map([["P9", 1]]) });
  assert.match(resetText, /状态：自定义值 paused/);
  assert.match(resetText, /优先级/);
  assert.match(resetText, /原值保留/);
  assert.equal(createDefaultEnumCatalog().snapshot().version, 1);
});
