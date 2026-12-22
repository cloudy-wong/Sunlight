import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTION_COLUMN,
  buildTableColumns,
  columnById,
  columnCellDisplay,
  customColumnId,
  moveColumnInOrder,
  persistableColumnPrefs,
  reorderColumn,
  resetColumnLayout,
  resolveColumnLayout,
  setColumnHidden,
} from "../../src/features/tasks/columns/model";

const coreIds = ["title", "status", "priority", "due", "owner", "action"];

test("列注册：核心列 + 自定义字段列 + 操作列；自定义列自动追加且可排序", () => {
  const base = buildTableColumns();
  assert.deepEqual(base.map((c) => c.id), coreIds);
  assert.equal(base[base.length - 1].id, ACTION_COLUMN.id);
  assert.equal(base[0].sortField, "file.name");
  assert.equal(base[0].editable, undefined);
  assert.equal(base[5].sortField, null);

  const withCustom = buildTableColumns([
    { key: "stage", label: "阶段", type: "string" },
    { key: "客户等级", label: "客户等级", type: "string" },
  ]);
  assert.deepEqual(withCustom.map((c) => c.id), [
    ...coreIds.slice(0, 5),
    customColumnId("stage"),
    customColumnId("客户等级"),
    "action",
  ]);
  const stage = columnById(withCustom, customColumnId("stage"));
  assert.equal(stage?.customField, "stage");
  assert.equal(stage?.sortField, "stage");
  assert.equal(stage?.label, "阶段");
  assert.equal(stage?.kind, "data");
  // 同名/空 key 不重复注册
  const dup = buildTableColumns([
    { key: "stage", label: "阶段" },
    { key: "stage", label: "阶段2" },
    { key: "  ", label: "空" },
  ]);
  assert.equal(dup.filter((c) => c.id === customColumnId("stage")).length, 1);
});

test("默认布局：偏好为空时保持默认顺序与全部可见", () => {
  const columns = buildTableColumns([{ key: "stage", label: "阶段" }]);
  const layout = resolveColumnLayout(columns, {});
  assert.deepEqual(layout.order, [...coreIds.slice(0, 5), customColumnId("stage"), "action"]);
  assert.equal(layout.visible.length, layout.all.length);
  assert.equal(layout.hidden.length, 0);
  assert.equal(layout.allHidden, false);
  assert.deepEqual(layout.unknownOrder, []);
  assert.deepEqual(layout.unknownHidden, []);
});

test("列序：偏好顺序生效；未提及的新列追加且操作列保持在末尾", () => {
  const oldColumns = buildTableColumns([{ key: "stage", label: "阶段" }]);
  const saved = resolveColumnLayout(oldColumns, {
    columnOrder: ["owner", "title", "status", "priority", "due", customColumnId("stage"), "action"],
    hiddenColumns: ["due"],
  });
  assert.deepEqual(saved.order, ["owner", "title", "status", "priority", "due", customColumnId("stage"), "action"]);
  assert.deepEqual(saved.hidden.map((c) => c.id), ["due"]);

  // 新增自定义字段：旧布局不丢，新列追加在操作列前
  const newColumns = buildTableColumns([
    { key: "stage", label: "阶段" },
    { key: "后来字段", label: "后来字段" },
  ]);
  const afterAdd = resolveColumnLayout(newColumns, {
    columnOrder: saved.order,
    hiddenColumns: ["due"],
  });
  assert.deepEqual(afterAdd.order, [
    "owner",
    "title",
    "status",
    "priority",
    "due",
    customColumnId("stage"),
    customColumnId("后来字段"),
    "action",
  ]);
  assert.deepEqual(afterAdd.hidden.map((c) => c.id), ["due"]);
});

test("未知/已删除列 id 与越界/重复偏好安全忽略，不崩溃", () => {
  const columns = buildTableColumns([{ key: "stage", label: "阶段" }]);
  const layout = resolveColumnLayout(columns, {
    columnOrder: ["ghost", "title", "title", "", "owner", "action"],
    hiddenColumns: ["ghost-hidden", "status", "status", "due"],
  });
  assert.deepEqual(layout.unknownOrder, ["ghost"]);
  assert.deepEqual(layout.unknownHidden, ["ghost-hidden"]);
  assert.deepEqual(layout.order, ["title", "owner", "status", "priority", "due", customColumnId("stage"), "action"]);
  assert.deepEqual(layout.hidden.map((c) => c.id), ["status", "due"]);
  assert.deepEqual(layout.visible.map((c) => c.id), ["title", "owner", "priority", customColumnId("stage"), "action"]);
});

test("键盘/按钮调序：相邻交换与边界保持", () => {
  const columns = buildTableColumns();
  const prefs = { columnOrder: [], hiddenColumns: [] };
  const movedDown = moveColumnInOrder(columns, prefs, "title", 1);
  assert.deepEqual(movedDown.columnOrder.slice(0, 3), ["status", "title", "priority"]);
  const movedUp = moveColumnInOrder(columns, movedDown, "title", -1);
  assert.deepEqual(movedUp.columnOrder.slice(0, 3), ["title", "status", "priority"]);
  assert.deepEqual(movedUp.columnOrder, coreIds);
  assert.deepEqual(moveColumnInOrder(columns, prefs, "title", -1).columnOrder, coreIds);
  assert.deepEqual(moveColumnInOrder(columns, prefs, "action", 1).columnOrder, coreIds);
  assert.deepEqual(moveColumnInOrder(columns, prefs, "ghost", 1).columnOrder, coreIds);
  // 操作列也能调序
  const actionUp = moveColumnInOrder(columns, prefs, "action", -1);
  assert.deepEqual(actionUp.columnOrder, ["title", "status", "priority", "due", "action", "owner"]);
});

test("拖拽调序：放到目标前后；同列/未知列不变", () => {
  const columns = buildTableColumns();
  const prefs = { columnOrder: [], hiddenColumns: [] };
  const before = reorderColumn(columns, prefs, "owner", "status", "before");
  assert.deepEqual(before.columnOrder, ["title", "owner", "status", "priority", "due", "action"]);
  const after = reorderColumn(columns, prefs, "title", "owner", "after");
  assert.deepEqual(after.columnOrder, ["status", "priority", "due", "owner", "title", "action"]);
  assert.deepEqual(reorderColumn(columns, prefs, "title", "title", "after").columnOrder, coreIds);
  assert.deepEqual(reorderColumn(columns, prefs, "ghost", "title", "after").columnOrder, coreIds);
  assert.deepEqual(reorderColumn(columns, prefs, "title", "ghost", "before").columnOrder, coreIds);
  // 隐藏集合在调序时保留
  const withHidden = reorderColumn(columns, { columnOrder: [], hiddenColumns: ["due"] }, "owner", "title", "before");
  assert.deepEqual(withHidden.hiddenColumns, ["due"]);
});

test("显隐：逐列隐藏/恢复（含操作列）；支持全部隐藏并标记 allHidden", () => {
  const columns = buildTableColumns();
  let prefs = { columnOrder: [] as string[], hiddenColumns: [] as string[] };
  prefs = setColumnHidden(columns, prefs, "action", true);
  assert.deepEqual(prefs.hiddenColumns, ["action"]);
  prefs = setColumnHidden(columns, prefs, "due", true);
  assert.deepEqual(prefs.hiddenColumns, ["due", "action"]);
  prefs = setColumnHidden(columns, prefs, "due", false);
  assert.deepEqual(prefs.hiddenColumns, ["action"]);
  assert.deepEqual(setColumnHidden(columns, prefs, "ghost", true).hiddenColumns, ["action"]);

  let all = { columnOrder: [] as string[], hiddenColumns: [] as string[] };
  for (const column of columns) {
    all = setColumnHidden(columns, all, column.id, true);
  }
  const layout = resolveColumnLayout(columns, all);
  assert.equal(layout.visible.length, 0);
  assert.equal(layout.allHidden, true);
  assert.equal(layout.hidden.length, columns.length);
  // 恢复默认
  const reset = resetColumnLayout();
  assert.deepEqual(reset, { columnOrder: [], hiddenColumns: [] });
  const restored = resolveColumnLayout(columns, reset);
  assert.equal(restored.visible.length, columns.length);
  assert.equal(restored.allHidden, false);
});

test("持久化规范化：只保存已知列顺序与隐藏集合，未知列不写回", () => {
  const columns = buildTableColumns([{ key: "stage", label: "阶段" }]);
  const normalized = persistableColumnPrefs(columns, {
    columnOrder: ["ghost", "owner", "title"],
    hiddenColumns: ["gone", "priority"],
  });
  assert.deepEqual(normalized.columnOrder, [
    "owner",
    "title",
    "status",
    "priority",
    "due",
    customColumnId("stage"),
    "action",
  ]);
  assert.deepEqual(normalized.hiddenColumns, ["priority"]);
  // 调序/隐藏操作会保留未知隐藏列之外的全部规范信息
  const moved = moveColumnInOrder(columns, { columnOrder: normalized.columnOrder, hiddenColumns: ["priority"] }, "owner", 1);
  assert.equal(moved.columnOrder[0], "title");
  assert.equal(moved.columnOrder[1], "owner");
  assert.deepEqual(moved.hiddenColumns, ["priority"]);
});

test("单元格显示：缺值/空串/空列表中性“—”；列表合并；标量安全转文本", () => {
  assert.deepEqual(columnCellDisplay(undefined), { text: "—", missing: true });
  assert.deepEqual(columnCellDisplay(null), { text: "—", missing: true });
  assert.deepEqual(columnCellDisplay("   "), { text: "—", missing: true });
  assert.deepEqual(columnCellDisplay([]), { text: "—", missing: true });
  assert.deepEqual(columnCellDisplay(" beta "), { text: "beta", missing: false });
  assert.deepEqual(columnCellDisplay(5), { text: "5", missing: false });
  assert.deepEqual(columnCellDisplay(0), { text: "0", missing: false });
  assert.deepEqual(columnCellDisplay(false), { text: "否", missing: false });
  assert.deepEqual(columnCellDisplay(true), { text: "是", missing: false });
  assert.deepEqual(columnCellDisplay(["a", "b", "", null]), { text: "a, b", missing: false });
  assert.deepEqual(columnCellDisplay({ k: 1 }), { text: '{"k":1}', missing: false });
  assert.deepEqual(columnCellDisplay({}), { text: "—", missing: true });
  assert.equal(columnCellDisplay(NaN).missing, true);
});
