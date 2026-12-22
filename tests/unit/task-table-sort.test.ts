import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultEnumCatalog } from "../../src/core/enums";
import { createFieldRegistry } from "../../src/core/fields";
import {
  columnSortField,
  defaultSort,
  isDefaultSort,
  isSortableField,
  normalizeSortPreference,
  sortDirectionLabels,
  sortFieldLabel,
  sortHintForField,
  sortPreferenceOf,
  sortSummary,
  sortTableRows,
  sortableFields,
  toggleSort,
  type SortableRow,
  type TableSort,
} from "../../src/features/tasks/sort/model";

const registry = createFieldRegistry({
  definitions: [
    { key: "score", label: "评分", type: "number" },
    { key: "客户等级", label: "客户等级", type: "string" },
    { key: "备注只读", label: "备注只读", type: "string", capabilities: { sort: false } },
  ],
});
const context = { registry, enums: createDefaultEnumCatalog() };

function row(path: string, values: Record<string, unknown>): SortableRow {
  return { path, values };
}

function paths(rows: readonly SortableRow[]): string[] {
  return rows.map((item) => item.path);
}

test("可排序字段来自字段目录：内置字段与自定义字段自动可排，禁用排序的字段被排除", () => {
  const ids = sortableFields(context).map((def) => def.key);
  assert.ok(ids.includes("due"));
  assert.ok(ids.includes("status"));
  assert.ok(ids.includes("priority"));
  assert.ok(ids.includes("file.name"));
  assert.ok(ids.includes("score"));
  assert.ok(ids.includes("客户等级"));
  assert.ok(!ids.includes("备注只读"));
  assert.equal(isSortableField("score", context), true);
  assert.equal(isSortableField("备注只读", context), false);
  assert.equal(isSortableField("不存在", context), false);
  assert.equal(isSortableField("", context), false);
  assert.equal(sortFieldLabel("score", context), "评分");
  assert.equal(sortFieldLabel("", context), "未排序");
  assert.equal(columnSortField("title"), "file.name");
  assert.equal(columnSortField("due"), "due");
});

test("切换排序：同字段 asc→desc→asc，换字段从 asc 开始；默认与判等", () => {
  assert.deepEqual(defaultSort(), { field: "due", dir: "asc" });
  assert.equal(isDefaultSort(defaultSort()), true);
  assert.equal(isDefaultSort(null), false);
  const first = toggleSort(null, "status");
  assert.deepEqual(first, { field: "status", dir: "asc" });
  const second = toggleSort(first, "status");
  assert.deepEqual(second, { field: "status", dir: "desc" });
  const third = toggleSort(second, "status");
  assert.deepEqual(third, { field: "status", dir: "asc" });
  const other = toggleSort(second, "priority");
  assert.deepEqual(other, { field: "priority", dir: "asc" });
});

test("枚举按配置顺序；未知值排配置值之后、缺值恒排最后，降序不翻转未知/缺失桶", () => {
  const rows: readonly SortableRow[] = [
    row("t-done.md", { status: "done" }),
    row("t-missing.md", { status: "" }),
    row("t-todo.md", { status: "todo" }),
    row("t-unknown.md", { status: "someday" }),
    row("t-doing.md", { status: "doing" }),
  ];
  assert.deepEqual(paths(sortTableRows(rows, { field: "status", dir: "asc" }, context).rows), [
    "t-todo.md",
    "t-doing.md",
    "t-done.md",
    "t-unknown.md",
    "t-missing.md",
  ]);
  assert.deepEqual(paths(sortTableRows(rows, { field: "status", dir: "desc" }, context).rows), [
    "t-done.md",
    "t-doing.md",
    "t-todo.md",
    "t-unknown.md",
    "t-missing.md",
  ]);
});

test("日期按时间、数字按数值、文本按不区分大小写规则；非法/缺失值排在最后", () => {
  const dated: readonly SortableRow[] = [
    row("d-late.md", { due: "2026-12-30" }),
    row("d-missing.md", { due: "" }),
    row("d-early.md", { due: "2026-12-01" }),
    row("d-bad.md", { due: "not-a-date" }),
  ];
  assert.deepEqual(paths(sortTableRows(dated, { field: "due", dir: "asc" }, context).rows), [
    "d-early.md",
    "d-late.md",
    "d-bad.md",
    "d-missing.md",
  ]);
  assert.deepEqual(paths(sortTableRows(dated, { field: "due", dir: "desc" }, context).rows), [
    "d-late.md",
    "d-early.md",
    "d-bad.md",
    "d-missing.md",
  ]);

  const scored: readonly SortableRow[] = [
    row("s10.md", { score: 10 }),
    row("s2.md", { score: 2 }),
    row("s-missing.md", { score: "" }),
    row("s-bad.md", { score: "abc" }),
  ];
  assert.deepEqual(paths(sortTableRows(scored, { field: "score", dir: "asc" }, context).rows), [
    "s2.md",
    "s10.md",
    "s-bad.md",
    "s-missing.md",
  ]);
  assert.deepEqual(paths(sortTableRows(scored, { field: "score", dir: "desc" }, context).rows), [
    "s10.md",
    "s2.md",
    "s-bad.md",
    "s-missing.md",
  ]);

  const named: readonly SortableRow[] = [
    row("n-bob.md", { owner: "bob" }),
    row("n-Alice.md", { owner: "Alice" }),
    row("n-missing.md", { owner: "" }),
  ];
  assert.deepEqual(paths(sortTableRows(named, { field: "owner", dir: "asc" }, context).rows), [
    "n-Alice.md",
    "n-bob.md",
    "n-missing.md",
  ]);
});

test("同值排序稳定：输入顺序不同结果都按 path 升序兜底；未设置排序时按路径升序", () => {
  const a = row("tasks/a.md", { status: "doing" });
  const b = row("tasks/b.md", { status: "doing" });
  const c = row("tasks/c.md", { status: "doing" });
  const forward = sortTableRows([b, a, c], { field: "status", dir: "asc" }, context).rows;
  const reversed = sortTableRows([c, a, b], { field: "status", dir: "asc" }, context).rows;
  assert.deepEqual(paths(forward), ["tasks/a.md", "tasks/b.md", "tasks/c.md"]);
  assert.deepEqual(paths(reversed), ["tasks/a.md", "tasks/b.md", "tasks/c.md"]);
  const desc = sortTableRows([c, a, b], { field: "status", dir: "desc" }, context).rows;
  assert.deepEqual(paths(desc), ["tasks/a.md", "tasks/b.md", "tasks/c.md"]);

  const cleared = sortTableRows([c, b, a], null, context).rows;
  assert.deepEqual(paths(cleared), ["tasks/a.md", "tasks/b.md", "tasks/c.md"]);
});

test("自定义字段无需改视图即可排序；旧行缺少 values 时从显示字段回退", () => {
  const rows: readonly SortableRow[] = [
    row("c-beta.md", { 客户等级: "beta" }),
    row("c-alpha.md", { 客户等级: "alpha" }),
    { path: "c-legacy.md" } as SortableRow,
  ];
  assert.deepEqual(paths(sortTableRows(rows, { field: "客户等级", dir: "asc" }, context).rows), [
    "c-alpha.md",
    "c-beta.md",
    "c-legacy.md",
  ]);
  assert.deepEqual(paths(sortTableRows(rows, { field: "客户等级", dir: "desc" }, context).rows), [
    "c-beta.md",
    "c-alpha.md",
    "c-legacy.md",
  ]);

  const legacy: readonly SortableRow[] = [
    { path: "l-b.md", status: "todo" } as SortableRow,
    { path: "l-a.md", status: "done" } as SortableRow,
  ];
  assert.deepEqual(
    paths(
      sortTableRows(legacy, { field: "status", dir: "asc" }, context).rows,
    ),
    ["l-b.md", "l-a.md"],
  );
});

test("排序偏好归一：字段/方向往返一致，非法方向回退升序并报告，未知或不可排字段安全忽略", () => {
  const sort: TableSort = { field: "score", dir: "desc" };
  const pref = sortPreferenceOf(sort);
  assert.deepEqual(pref, { field: "score", dir: "desc" });
  const round = normalizeSortPreference(pref, context);
  assert.deepEqual(round.sort, sort);
  assert.equal(round.dropped, 0);
  assert.deepEqual(normalizeSortPreference(sortPreferenceOf(null), context), {
    sort: null,
    dropped: 0,
    messages: [],
  });

  const badDir = normalizeSortPreference({ field: "score", dir: "sideways" }, context);
  assert.deepEqual(badDir.sort, { field: "score", dir: "asc" });
  assert.equal(badDir.dropped, 1);
  assert.match(badDir.messages[0], /方向/);

  const unknown = normalizeSortPreference({ field: "ghost", dir: "asc" }, context);
  assert.equal(unknown.sort, null);
  assert.equal(unknown.dropped, 1);

  const notSortable = normalizeSortPreference({ field: "备注只读", dir: "asc" }, context);
  assert.equal(notSortable.sort, null);
  assert.equal(notSortable.dropped, 1);

  const badShape = normalizeSortPreference("due:asc", context);
  assert.equal(badShape.sort, null);
  assert.equal(badShape.dropped, 1);

  const missingField = normalizeSortPreference({ dir: "asc" }, context);
  assert.equal(missingField.sort, null);
  assert.equal(missingField.dropped, 1);
});

test("排序说明与方向文案由字段类型/枚举目录生成，不写死字段名", () => {
  const enums = createDefaultEnumCatalog();
  const statusDef = registry.get("status");
  assert.deepEqual(sortDirectionLabels(statusDef, enums), {
    asc: "按配置顺序",
    desc: "逆配置顺序",
  });
  assert.deepEqual(sortDirectionLabels(registry.get("due"), enums), {
    asc: "升序",
    desc: "降序",
  });
  assert.match(sortHintForField("status", context), /配置的选项顺序/);
  assert.match(sortHintForField("due", context), /日期/);
  assert.match(sortHintForField("score", context), /数字/);
  assert.match(sortHintForField("owner", context), /文本/);
  assert.match(sortHintForField("备注只读", context), /不支持排序/);
  assert.match(sortHintForField("ghost", context), /不存在/);
  assert.match(sortHintForField(null, context), /路径/);

  assert.equal(sortSummary(null, context), "按路径（未排序）");
  assert.equal(sortSummary({ field: "due", dir: "asc" }, context), "截止日期 · 升序");
  assert.equal(sortSummary({ field: "status", dir: "desc" }, context), "状态 · 逆配置顺序");
  assert.equal(sortSummary({ field: "score", dir: "desc" }, context), "评分 · 降序");
});
