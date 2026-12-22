import assert from "node:assert/strict";
import test from "node:test";
import { createFieldRegistry } from "../../src/core/fields";
import { createDefaultEnumCatalog } from "../../src/core/enums";
import {
  conditionsToPreferences,
  enumOptionsForField,
  filterTableRows,
  formatFilterCondition,
  hasActiveFilters,
  inUseFieldValues,
  normalizeFilterPreferences,
  parseFilterInput,
  searchQueryOf,
  setSearchCondition,
  tableEmptyKind,
  validateTaskFilterCondition,
  type FilterableRow,
  type TaskFilterCondition,
} from "../../src/features/tasks/filter/model";

const registry = createFieldRegistry({
  definitions: [{ key: "客户等级", label: "客户等级", type: "string" }],
});
const context = { registry, enums: createDefaultEnumCatalog() };

const rows: readonly FilterableRow[] = [
  {
    path: "tasks/alpha.md",
    values: {
      title: "Alpha",
      status: "doing",
      priority: "P1",
      due: "2026-12-30",
      owner: "张三",
      客户等级: "重点",
    },
  },
  {
    path: "tasks/beta.md",
    values: {
      title: "Beta",
      status: "todo",
      priority: "P0",
      due: "2026-12-20",
      owner: "李四",
      客户等级: "普通",
    },
  },
  {
    path: "tasks/gamma.md",
    values: {
      title: "Gamma",
      status: "doing",
      priority: "P1",
      due: "",
      owner: "",
      客户等级: "重点",
    },
  },
];

function paths(result: readonly FilterableRow[]): string[] {
  return result.map((row) => row.path);
}

test("统一筛选条件覆盖状态/优先级/日期/负责人/文本搜索并支持 AND 组合", () => {
  const conditions: TaskFilterCondition[] = [
    { fieldId: "status", operator: "=", value: "doing" },
    { fieldId: "priority", operator: "=", value: "P1" },
    { fieldId: "due", operator: ">=", value: "2026-12-25" },
    { fieldId: "owner", operator: "contains", value: "张" },
  ];
  assert.deepEqual(paths(filterTableRows(rows, conditions, context).rows), ["tasks/alpha.md"]);

  const search = setSearchCondition(conditions, "alpha");
  assert.deepEqual(paths(filterTableRows(rows, search, context).rows), ["tasks/alpha.md"]);
  assert.equal(searchQueryOf(search), "alpha");
  assert.equal(hasActiveFilters(search), true);
  assert.equal(hasActiveFilters([]), false);
  assert.equal(formatFilterCondition(search[0], context), "文件路径 包含 alpha");
});

test("枚举字段的任一、缺失、清除和空结果区分", () => {
  const doing = filterTableRows(rows, [{ fieldId: "status", operator: "=", value: "doing" }], context);
  assert.deepEqual(paths(doing.rows), ["tasks/alpha.md", "tasks/gamma.md"]);

  const any = filterTableRows(
    rows,
    [{ fieldId: "status", operator: "in", value: ["doing", "todo"] }],
    context,
  );
  assert.equal(any.rows.length, 3);

  const missingDue = filterTableRows(rows, [{ fieldId: "due", operator: "=", value: null }], context);
  assert.deepEqual(paths(missingDue.rows), ["tasks/gamma.md"]);

  const cleared = filterTableRows(rows, [], context);
  assert.equal(cleared.rows.length, 3);
  assert.equal(tableEmptyKind(rows.length, cleared.rows.length, []), null);
  assert.equal(
    tableEmptyKind(rows.length, 0, [{ fieldId: "status", operator: "=", value: "done" }]),
    "no-match",
  );
  assert.equal(tableEmptyKind(0, 0, []), "no-tasks");
  assert.equal(tableEmptyKind(3, 0, []), null);
});

test("自定义字段无需改视图即可筛选、格式化与校验", () => {
  const custom: TaskFilterCondition = { fieldId: "客户等级", operator: "=", value: "重点" };
  assert.deepEqual(paths(filterTableRows(rows, [custom], context).rows), [
    "tasks/alpha.md",
    "tasks/gamma.md",
  ]);
  assert.equal(validateTaskFilterCondition(custom, context), null);
  assert.equal(formatFilterCondition(custom, context), "客户等级 等于 重点");
  assert.equal(
    validateTaskFilterCondition({ fieldId: "未知字段", operator: "=", value: "x" }, context)?.code,
    "UNKNOWN_FIELD",
  );
});

test("枚举可选项保留未知/已删在用值，操作符、值和搜索条件由同一模型解析", () => {
  const options = enumOptionsForField("status", inUseFieldValues(rows, "status").concat("legacy"), context);
  assert.deepEqual(
    options.map((option) => option.value),
    ["todo", "doing", "blocked", "done", "cancelled", "legacy"],
  );
  const legacy = options.find((option) => option.value === "legacy");
  assert.equal(legacy?.label, "legacy");
  assert.equal(legacy?.configured, false);

  const def = registry.get("due");
  assert.ok(def !== undefined);
  assert.equal(parseFilterInput(def, "=", { raw: "2026-02-30" }).ok, false);
  assert.equal(parseFilterInput(def, "=", { missing: true }).ok, true);
  assert.deepEqual(parseFilterInput(def, "in", { raw: "2026-12-30\n2026-12-31" }), {
    ok: true,
    value: ["2026-12-30", "2026-12-31"],
  });

  assert.deepEqual(normalizeFilterPreferences([{ field: "status", operator: "=", value: true }], context), {
    conditions: [],
    dropped: 1,
    messages: ["旧布尔筛选值不受支持，已忽略：status"],
  });
});

test("筛选条件转偏好后可归一、去重搜索并移除单条", () => {
  const conditions = setSearchCondition(
    [
      { fieldId: "status", operator: "=", value: "doing" },
      { fieldId: "status", operator: "=", value: "todo" },
    ],
    "tasks/",
  );
  const prefs = conditionsToPreferences(conditions);
  assert.deepEqual(prefs[0], { field: "file.path", operator: "contains", value: "tasks/" });
  const normalized = normalizeFilterPreferences(prefs, context);
  assert.equal(normalized.dropped, 0);
  assert.deepEqual(normalized.conditions, conditions);
  assert.deepEqual(searchQueryOf(setSearchCondition(conditions, "")), "");
  assert.equal(setSearchCondition(conditions, "").length, 2);
  assert.deepEqual(searchQueryOf(setSearchCondition(conditions, "next")), "next");
  assert.equal(setSearchCondition(conditions, "next").length, 3);
});
