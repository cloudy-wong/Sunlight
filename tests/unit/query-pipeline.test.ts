import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultEnumCatalog, type EnumCatalog } from "../../src/core/enums";
import {
  CORE_FIELD_CATALOG,
  createFieldRegistry,
} from "../../src/core/fields";
import {
  PIPELINE_DEFAULT_PAGE_SIZE,
  PIPELINE_MAX_PAGE_SIZE,
  filterRecords,
  paginateRecords,
  runQueryPipeline,
  sortRecords,
  type PipelineFilterCondition,
  type PipelineIssue,
  type PipelineRecord,
  type PipelineSortKey,
  type QueryPipelineContext,
} from "../../src/core/query/pipeline";

type RowInput = Readonly<Record<string, unknown>>;

function makeRow(path: string, values: RowInput = {}, mtimeMs?: number): PipelineRecord {
  return mtimeMs === undefined ? { path, values } : { path, values, mtimeMs };
}

function paths(rows: readonly PipelineRecord[]): string[] {
  return rows.map((row) => row.path);
}

function filteredPaths(
  rows: readonly PipelineRecord[],
  conditions: readonly PipelineFilterCondition[],
  context?: QueryPipelineContext,
): string[] {
  return paths(filterRecords(rows, conditions, context).rows);
}

function sortedPaths(
  rows: readonly PipelineRecord[],
  sort: readonly PipelineSortKey[],
  context?: QueryPipelineContext,
): string[] {
  return paths(sortRecords(rows, sort, context).rows);
}

function codes(issues: readonly PipelineIssue[]): string[] {
  return issues.map((issue) => issue.code);
}

// ---------------------------------------------------------------------------
// Filter matrix
// ---------------------------------------------------------------------------

const matrixRows: readonly PipelineRecord[] = [
  makeRow("a.md", {
    status: "todo",
    priority: "P0",
    estimate_min: 5,
    due: "2026-12-01",
    owner: "Alice",
    authors: ["Urgent", "frontend"],
    depends_on: ["t1"],
    rating: 4,
  }),
  makeRow("b.md", {
    status: "doing",
    priority: "P1",
    estimate_min: 10,
    due: "2026-12-10",
    owner: "bob",
    authors: ["backend"],
    depends_on: ["t1", "t2"],
    rating: 2,
  }),
  makeRow("c.md", {
    status: "done",
    priority: "P2",
    estimate_min: 15,
    due: "2026-12-20",
    owner: "ALICE",
    authors: ["urgent"],
    depends_on: ["t2"],
  }),
  makeRow("parked.md", {
    status: "parked",
    priority: "weird",
    estimate_min: "12",
    due: "2026-02-30",
    owner: "",
    authors: [],
    depends_on: [],
  }),
  makeRow("missing.md", {}),
  makeRow("null.md", { status: null, estimate_min: null, due: null, owner: null, authors: null }),
];

test("枚举字段筛选 = / != / in：未知在用值仍可筛，缺失由 null 表达", () => {
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "status", operator: "=", value: "todo" }]), ["a.md"]);
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "status", operator: "in", value: ["todo", "doing"] }]),
    ["a.md", "b.md"],
  );
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "status", operator: "in", value: ["parked", null] }]),
    ["parked.md", "missing.md", "null.md"],
  );
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "status", operator: "=", value: null }]),
    ["missing.md", "null.md"],
  );
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "status", operator: "!=", value: "done" }]),
    ["a.md", "b.md", "parked.md", "missing.md", "null.md"],
  );
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "status", operator: "!=", value: null }]),
    ["a.md", "b.md", "c.md", "parked.md"],
  );
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "status", operator: "in", value: [] }]), []);
});

test("文本字段筛选：大小写不敏感、contains 子串、范围与缺值", () => {
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "owner", operator: "=", value: "alice" }]), [
    "a.md",
    "c.md",
  ]);
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "owner", operator: "contains", value: "LIC" }]), [
    "a.md",
    "c.md",
  ]);
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "owner", operator: ">", value: "a" }]), [
    "a.md",
    "b.md",
    "c.md",
  ]);
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "owner", operator: "=", value: null }]), [
    "parked.md",
    "missing.md",
    "null.md",
  ]);
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "owner", operator: "!=", value: "alice" }]), [
    "b.md",
    "parked.md",
    "missing.md",
    "null.md",
  ]);
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "owner", operator: "=", value: "" }]), []);
});

test("数字字段筛选：数值比较、错误类型/缺值不参与范围、!= 为等号否定", () => {
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "estimate_min", operator: ">=", value: 10 }]),
    ["b.md", "c.md"],
  );
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "estimate_min", operator: "<", value: 10 }]), ["a.md"]);
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "estimate_min", operator: "=", value: 10 }]), ["b.md"]);
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "estimate_min", operator: "=", value: 12 }]), []);
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "estimate_min", operator: "!=", value: 10 }]),
    ["a.md", "c.md", "parked.md", "missing.md", "null.md"],
  );
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "estimate_min", operator: "=", value: null }]), [
    "missing.md",
    "null.md",
  ]);
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "estimate_min", operator: "in", value: [5, 15] }]),
    ["a.md", "c.md"],
  );
});

test("日期字段筛选：严格 YYYY-MM-DD、范围/等值/缺值、非法日期不参与范围", () => {
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "due", operator: ">", value: "2026-12-05" }]), [
    "b.md",
    "c.md",
  ]);
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "due", operator: "in", value: ["2026-12-01", "2026-12-20"] }]),
    ["a.md", "c.md"],
  );
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "due", operator: "<=", value: "2026-12-10" }]),
    ["a.md", "b.md"],
  );
  // 非法日期属于“结构上非空但不可比较”：范围不匹配，= null 也不匹配。
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "due", operator: "=", value: null }]), [
    "missing.md",
    "null.md",
  ]);
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "due", operator: "!=", value: "2026-12-01" }]), [
    "b.md",
    "c.md",
    "parked.md",
    "missing.md",
    "null.md",
  ]);
  // 目标值非法：整条条件跳过并报告 issue，不抛错、不清空数据集。
  const invalid = filterRecords(matrixRows, [{ fieldId: "due", operator: "=", value: "2026-02-30" }]);
  assert.equal(invalid.rows.length, matrixRows.length);
  assert.deepEqual(codes(invalid.issues), ["INVALID_FILTER_VALUE"]);
});

test("列表字段筛选：= / != / contains 为成员语义，in 为交集，缺值由 null 匹配", () => {
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "authors", operator: "contains", value: "URGENT" }]), [
    "a.md",
    "c.md",
  ]);
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "authors", operator: "=", value: "frontend" }]), ["a.md"]);
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "authors", operator: "in", value: ["frontend", "backend"] }]),
    ["a.md", "b.md"],
  );
  assert.deepEqual(filteredPaths(matrixRows, [{ fieldId: "authors", operator: "!=", value: "urgent" }]), [
    "b.md",
    "parked.md",
    "missing.md",
    "null.md",
  ]);
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "depends_on", operator: "in", value: ["t2", "ghost"] }]),
    ["b.md", "c.md"],
  );
  assert.deepEqual(
    filteredPaths(matrixRows, [{ fieldId: "authors", operator: "=", value: null }]),
    ["parked.md", "missing.md", "null.md"],
  );
});

test("多条件 AND 与清除条件（空数组）", () => {
  const conditions: PipelineFilterCondition[] = [
    { fieldId: "status", operator: "!=", value: "done" },
    { fieldId: "estimate_min", operator: ">=", value: 5 },
    { fieldId: "authors", operator: "in", value: ["frontend", "backend"] },
  ];
  assert.deepEqual(filteredPaths(matrixRows, conditions), ["a.md", "b.md"]);
  assert.deepEqual(filteredPaths(matrixRows, []), paths(matrixRows));
  // 空条件返回新数组，保持原始顺序且不修改调用方输入。
  const before = [...matrixRows];
  const cleared = filterRecords(matrixRows, []);
  assert.deepEqual(paths(cleared.rows), paths(matrixRows));
  assert.notEqual(cleared.rows, matrixRows);
  assert.deepEqual([...matrixRows], before);
});

test("无效筛选条件跳过并报告 issue，不隐藏其他有效条件的结果", () => {
  const rows = matrixRows;
  const result = filterRecords(rows, [
    { fieldId: "no_such_field", operator: "=", value: "x" },
    { fieldId: "owner", operator: "=", value: "alice" },
    { fieldId: "authors", operator: ">", value: "a" },
    { fieldId: "estimate_min", operator: "contains", value: 1 },
    { fieldId: "estimate_min", operator: "in", value: "not-a-list" as unknown as string },
    { fieldId: "due", operator: "in", value: [20261201] },
  ]);
  assert.deepEqual(paths(result.rows), ["a.md", "c.md"]);
  assert.deepEqual(codes(result.issues), [
    "UNKNOWN_FIELD",
    "UNSUPPORTED_OPERATOR",
    "UNSUPPORTED_OPERATOR",
    "INVALID_FILTER_VALUE",
    "INVALID_FILTER_VALUE",
  ]);
  assert.deepEqual(
    result.issues.map((issue) => issue.index),
    [0, 2, 3, 4, 5],
  );
  assert.equal(result.issues[0]?.fieldId, "no_such_field");
});

// ---------------------------------------------------------------------------
// Dynamic fields / enum ordering
// ---------------------------------------------------------------------------

test("自定义/中文 key 字段无需改管线：筛选与排序直接来自注册表", () => {
  const registry = createFieldRegistry();
  registry.register({ key: "custom_score", label: "自定义分", type: "number" });
  registry.register({ key: "中文评分", label: "中文评分", type: "number" });
  registry.register({ key: "weights", label: "权重", type: "number[]" });
  const context: QueryPipelineContext = { registry };
  const rows = [
    makeRow("r1.md", { custom_score: 5, 中文评分: 91, weights: [2, 10] }),
    makeRow("r2.md", { custom_score: 12, 中文评分: 82, weights: [1, 5] }),
    makeRow("r3.md", { custom_score: 8, 中文评分: 95, weights: [1, 2] }),
    makeRow("r4.md", {}),
  ];
  assert.deepEqual(
    filteredPaths(rows, [{ fieldId: "custom_score", operator: ">=", value: 8 }], context),
    ["r2.md", "r3.md"],
  );
  assert.deepEqual(
    filteredPaths(rows, [{ fieldId: "中文评分", operator: ">", value: 90 }], context),
    ["r1.md", "r3.md"],
  );
  assert.deepEqual(
    sortedPaths(rows, [{ fieldId: "custom_score", dir: "desc" }], context),
    ["r2.md", "r3.md", "r1.md", "r4.md"],
  );
  assert.deepEqual(
    filteredPaths(rows, [{ fieldId: "weights", operator: "in", value: [10, 5] }], context),
    ["r1.md", "r2.md"],
  );
  assert.deepEqual(
    sortedPaths(rows, [{ fieldId: "weights", dir: "asc" }], context),
    ["r3.md", "r2.md", "r1.md", "r4.md"],
  );
});

test("枚举排序按配置顺序；未知/已删除在配置值后、缺值恒最后；同值 tie-break 稳定", () => {
  const rows = [
    makeRow("s1.md", { status: "todo" }),
    makeRow("s2.md", { status: "doing" }),
    makeRow("s3.md", { status: "blocked" }),
    makeRow("s4.md", { status: "done" }),
    makeRow("s5.md", { status: "cancelled" }),
    makeRow("s6-legacy.md", { status: "legacy" }),
    makeRow("s7-archived.md", { status: "archived" }),
    makeRow("z-missing.md", {}),
    makeRow("a-missing.md", { status: "" }),
  ];
  assert.deepEqual(
    sortedPaths(rows, [{ fieldId: "status", dir: "asc" }], { enums: createDefaultEnumCatalog() }),
    [
      "s1.md",
      "s2.md",
      "s3.md",
      "s4.md",
      "s5.md",
      // 未知值在 desc 时按文本反向，但始终位于配置值之后；这里验证 asc 文本顺序。
      "s7-archived.md",
      "s6-legacy.md",
      "a-missing.md",
      "z-missing.md",
    ],
  );
  assert.deepEqual(
    sortedPaths(rows, [{ fieldId: "status", dir: "desc" }], { enums: createDefaultEnumCatalog() }),
    [
      "s5.md",
      "s4.md",
      "s3.md",
      "s2.md",
      "s1.md",
      "s6-legacy.md",
      "s7-archived.md",
      "a-missing.md",
      "z-missing.md",
    ],
  );
});

test("枚举重排 / 删除值 / 移除枚举定义后，管线用新顺序且旧值仍能筛排", () => {
  const rows = [
    makeRow("r-todo.md", { status: "todo" }),
    makeRow("r-doing.md", { status: "doing" }),
    makeRow("r-done.md", { status: "done" }),
    makeRow("r-blocked.md", { status: "blocked" }),
    makeRow("r-else.md", { status: "other" }),
    makeRow("r-missing.md", {}),
  ];
  const reordered = createDefaultEnumCatalog().reorderValues("status", [
    "done",
    "todo",
    "doing",
    "blocked",
    "cancelled",
  ]);
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "status", dir: "asc" }], { enums: reordered }), [
    "r-done.md",
    "r-todo.md",
    "r-doing.md",
    "r-blocked.md",
    "r-else.md",
    "r-missing.md",
  ]);
  // 删除定义后，旧值 "blocked" 仍可筛选；排序时归入未知桶，位于已配置值之后。
  const removed = reordered.removeValue("status", "blocked");
  assert.deepEqual(
    filteredPaths(rows, [{ fieldId: "status", operator: "=", value: "blocked" }], { enums: removed }),
    ["r-blocked.md"],
  );
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "status", dir: "asc" }], { enums: removed }), [
    "r-done.md",
    "r-todo.md",
    "r-doing.md",
    "r-blocked.md",
    "r-else.md",
    "r-missing.md",
  ]);
  // 整个枚举定义被移除：退回普通文本排序，原始值仍可筛选。
  const without = createDefaultEnumCatalog().withoutEnum("status");
  assert.deepEqual(
    filteredPaths(rows, [{ fieldId: "status", operator: "in", value: ["blocked", "other"] }], { enums: without }),
    ["r-blocked.md", "r-else.md"],
  );
  const plain = sortedPaths(rows, [{ fieldId: "status", dir: "asc" }], { enums: without });
  assert.deepEqual(plain.slice(-1), ["r-missing.md"]);
  assert.equal(plain.length, rows.length);
});

test("自定义枚举（独立字段）可排序并遵循配置顺序", () => {
  const registry = createFieldRegistry();
  registry.register({ key: "ticket_state", label: "工单状态", type: "string" });
  const enums: EnumCatalog = createDefaultEnumCatalog().withDefinition({
    id: "ticket",
    field: "ticket_state",
    label: "工单状态",
    displayMode: "text",
    values: [
      { value: "open", label: "开放" },
      { value: "hold", label: "挂起" },
      { value: "closed", label: "关闭" },
    ],
  });
  const rows = [
    makeRow("t1.md", { ticket_state: "closed" }),
    makeRow("t2.md", { ticket_state: "open" }),
    makeRow("t3.md", { ticket_state: "legacy" }),
    makeRow("t4.md", { ticket_state: "hold" }),
    makeRow("t5.md", {}),
  ];
  assert.deepEqual(
    sortedPaths(rows, [{ fieldId: "ticket_state", dir: "asc" }], { registry, enums }),
    ["t2.md", "t4.md", "t1.md", "t3.md", "t5.md"],
  );
});

// ---------------------------------------------------------------------------
// Sort matrix
// ---------------------------------------------------------------------------

test("数字排序：数值序（非字典序）、非法/缺值恒最后、同值稳定", () => {
  const rows = [
    makeRow("p20-10.md", { estimate_min: 10 }),
    makeRow("p10-2b.md", { estimate_min: 2 }),
    makeRow("p10-2a.md", { estimate_min: 2 }),
    makeRow("p30-invalid.md", { estimate_min: "abc" }),
    makeRow("p40-missing.md", {}),
    makeRow("p50-nan.md", { estimate_min: Number.NaN }),
    makeRow("p00-neg.md", { estimate_min: -1 }),
  ];
  const asc = sortedPaths(rows, [{ fieldId: "estimate_min", dir: "asc" }]);
  assert.deepEqual(asc, [
    "p00-neg.md",
    "p10-2a.md",
    "p10-2b.md",
    "p20-10.md",
    "p30-invalid.md",
    "p40-missing.md",
    "p50-nan.md",
  ]);
  // 同值 2 在 asc/desc 中都按 path 升序；缺失/非法在 desc 仍排最后。
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "estimate_min", dir: "desc" }]), [
    "p20-10.md",
    "p10-2a.md",
    "p10-2b.md",
    "p00-neg.md",
    "p30-invalid.md",
    "p40-missing.md",
    "p50-nan.md",
  ]);
});

test("日期排序：时间序、非法/缺值恒最后", () => {
  const rows = [
    makeRow("d1.md", { due: "2026-03-01" }),
    makeRow("d2.md", { due: "2025-12-31" }),
    makeRow("d3-invalid.md", { due: "2026-02-30" }),
    makeRow("d4.md", { due: "2026-02-01" }),
    makeRow("d5-missing.md", {}),
  ];
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "due", dir: "asc" }]), [
    "d2.md",
    "d4.md",
    "d1.md",
    "d3-invalid.md",
    "d5-missing.md",
  ]);
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "due", dir: "desc" }]), [
    "d1.md",
    "d4.md",
    "d2.md",
    "d3-invalid.md",
    "d5-missing.md",
  ]);
});

test("文本排序：大小写不敏感的基本序、缺值最后、同值稳定", () => {
  const rows = [
    makeRow("p1-beta.md", { owner: "beta" }),
    makeRow("p2-Alpha.md", { owner: "Alpha" }),
    makeRow("p3-alpha.md", { owner: "alpha" }),
    makeRow("p4-gamma.md", { owner: "gamma" }),
    makeRow("p5-missing.md", {}),
    makeRow("p6-empty.md", { owner: "" }),
  ];
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "owner", dir: "asc" }]), [
    "p2-Alpha.md",
    "p3-alpha.md",
    "p1-beta.md",
    "p4-gamma.md",
    "p5-missing.md",
    "p6-empty.md",
  ]);
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "owner", dir: "desc" }]), [
    "p4-gamma.md",
    "p1-beta.md",
    "p2-Alpha.md",
    "p3-alpha.md",
    "p5-missing.md",
    "p6-empty.md",
  ]);
});

test("列表排序：按元素字典序、长度前缀规则与缺值最后", () => {
  const rows = [
    makeRow("l1-b.md", { authors: ["b"] }),
    makeRow("l2-az.md", { authors: ["a", "z"] }),
    makeRow("l3-a.md", { authors: ["a"] }),
    makeRow("l4-aa.md", { authors: ["a", "a"] }),
    makeRow("l5-empty.md", { authors: [] }),
    makeRow("l6-missing.md", {}),
  ];
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "authors", dir: "asc" }]), [
    "l3-a.md",
    "l4-aa.md",
    "l2-az.md",
    "l1-b.md",
    "l5-empty.md",
    "l6-missing.md",
  ]);
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "authors", dir: "desc" }]), [
    "l1-b.md",
    "l2-az.md",
    "l4-aa.md",
    "l3-a.md",
    "l5-empty.md",
    "l6-missing.md",
  ]);
});

test("多键排序：枚举优先级反向、日期升序与稳定兜底", () => {
  const rows = [
    makeRow("r1.md", { status: "done", priority: "P0", due: "2026-03-01" }),
    makeRow("r2.md", { status: "done", priority: "P0", due: "2026-02-01" }),
    makeRow("r3.md", { status: "done", priority: "P1", due: "2026-01-01" }),
    makeRow("r4.md", { status: "doing", priority: "P3", due: null }),
  ];
  assert.deepEqual(
    sortedPaths(
      rows,
      [
        { fieldId: "status", dir: "asc" },
        { fieldId: "priority", dir: "desc" },
        { fieldId: "due", dir: "asc" },
      ],
      { enums: createDefaultEnumCatalog() },
    ),
    ["r4.md", "r3.md", "r2.md", "r1.md"],
  );
});

test("空/未知/不可排排序键：回退 path 升序并报告 issue；无排序时默认 path 升序", () => {
  const rows = [
    makeRow("b.md", { owner: "z", status: "todo" }),
    makeRow("a.md", { owner: "a", status: "done" }),
    makeRow("c.md", { owner: "m", status: "doing" }),
  ];
  assert.deepEqual(sortedPaths(rows, []), ["a.md", "b.md", "c.md"]);
  const unknown = sortRecords(rows, [
    { fieldId: "nope", dir: "desc" },
    { fieldId: "owner", dir: "desc" },
  ]);
  assert.deepEqual(paths(unknown.rows), ["b.md", "c.md", "a.md"]);
  assert.deepEqual(codes(unknown.issues), ["UNKNOWN_SORT_FIELD"]);
  assert.equal(unknown.issues[0]?.index, 0);

  const registry = createFieldRegistry();
  registry.register({
    key: "locked_field",
    label: "只读字段",
    type: "number",
    capabilities: { sort: false, filter: false },
  });
  const context: QueryPipelineContext = { registry };
  const rows2 = [makeRow("x.md", { locked_field: 2, owner: "b" }), makeRow("a.md", { locked_field: 1, owner: "a" })];
  const unsortable = sortRecords(rows2, [{ fieldId: "locked_field", dir: "asc" }], context);
  assert.deepEqual(paths(unsortable.rows), ["a.md", "x.md"]);
  assert.deepEqual(codes(unsortable.issues), ["FIELD_NOT_SORTABLE"]);
  const unfilterable = filterRecords(rows2, [{ fieldId: "locked_field", operator: "=", value: 1 }], context);
  assert.equal(unfilterable.rows.length, 2);
  assert.deepEqual(codes(unfilterable.issues), ["FIELD_NOT_FILTERABLE"]);
});

test("file.* 伪字段支持筛选/排序且缺 mtime 置后", () => {
  const rows = [
    makeRow("Work/Alpha.md", { status: "todo" }, 200),
    makeRow("Personal/Beta.md", { status: "todo" }, 100),
    makeRow("Work/Gamma.md", { status: "done" }),
  ];
  assert.deepEqual(filteredPaths(rows, [{ fieldId: "file.folder", operator: "=", value: "Work" }]), [
    "Work/Alpha.md",
    "Work/Gamma.md",
  ]);
  assert.deepEqual(filteredPaths(rows, [{ fieldId: "file.name", operator: "contains", value: "beta" }]), [
    "Personal/Beta.md",
  ]);
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "file.name", dir: "asc" }]), [
    "Work/Alpha.md",
    "Personal/Beta.md",
    "Work/Gamma.md",
  ]);
  assert.deepEqual(sortedPaths(rows, [{ fieldId: "file.mtime", dir: "desc" }]), [
    "Work/Alpha.md",
    "Personal/Beta.md",
    "Work/Gamma.md",
  ]);
  assert.deepEqual(
    filteredPaths(rows, [{ fieldId: "file.mtime", operator: "=", value: null }]),
    ["Work/Gamma.md"],
  );
});

test("排序重复调用确定、同对象顺序不变，输入数组/记录不被修改", () => {
  const rows: PipelineRecord[] = [
    makeRow("b.md", { estimate_min: 2, status: "todo" }),
    makeRow("a.md", { estimate_min: 2, status: "doing" }),
    makeRow("c.md", { estimate_min: 1, status: "done" }),
  ];
  const frozenInput = [...rows];
  const sort: PipelineSortKey[] = [{ fieldId: "estimate_min", dir: "asc" }];
  const first = sortRecords(rows, sort).rows;
  const second = sortRecords(rows, sort).rows;
  assert.deepEqual(paths(first), ["c.md", "a.md", "b.md"]);
  assert.deepEqual(paths(second), paths(first));
  assert.deepEqual(rows, frozenInput);
  assert.equal(CORE_FIELD_CATALOG.typeOf("estimate_min"), "number");
});

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

function numberedRows(count: number, prefix = "r"): PipelineRecord[] {
  return Array.from({ length: count }, (_, index) =>
    makeRow(`${prefix}${String(index + 1).padStart(2, "0")}.md`, { estimate_min: index + 1 }),
  );
}

test("分页：总页数、1-based 范围、上下页、逐页遍历不漏不重", () => {
  const rows = numberedRows(25);
  const seen: string[] = [];
  for (let page = 1; page <= 3; page += 1) {
    const result = paginateRecords(rows, page, 10);
    const info = result.pageInfo;
    assert.equal(info.page, page);
    assert.equal(info.requestedPage, page);
    assert.equal(info.pageSize, 10);
    assert.equal(info.totalItems, 25);
    assert.equal(info.totalPages, 3);
    assert.equal(info.hasPrevious, page > 1);
    assert.equal(info.hasNext, page < 3);
    assert.equal(info.clamped, false);
    assert.deepEqual(result.issues, []);
    seen.push(...paths(result.rows));
  }
  assert.deepEqual(seen, paths(rows));
  assert.equal(new Set(seen).size, 25);

  const page1 = paginateRecords(rows, 1, 10);
  assert.deepEqual([page1.pageInfo.startIndex, page1.pageInfo.endIndex], [0, 10]);
  assert.deepEqual([page1.pageInfo.startOffset, page1.pageInfo.endOffset], [1, 10]);
  const page3 = paginateRecords(rows, 3, 10);
  assert.deepEqual([page3.pageInfo.startIndex, page3.pageInfo.endIndex], [20, 25]);
  assert.deepEqual([page3.pageInfo.startOffset, page3.pageInfo.endOffset], [21, 25]);
});

test("分页夹取：超过总页数、精确边界、空结果与末页删空", () => {
  const rows = numberedRows(25);
  const clamped = paginateRecords(rows, 99, 10);
  assert.equal(clamped.pageInfo.page, 3);
  assert.equal(clamped.pageInfo.requestedPage, 99);
  assert.equal(clamped.pageInfo.clamped, true);
  assert.deepEqual([clamped.pageInfo.startOffset, clamped.pageInfo.endOffset], [21, 25]);
  assert.deepEqual(clamped.issues, []);

  const exact = paginateRecords(numberedRows(20), 2, 10);
  assert.equal(exact.pageInfo.totalPages, 2);
  assert.deepEqual([exact.pageInfo.startOffset, exact.pageInfo.endOffset], [11, 20]);
  assert.equal(exact.pageInfo.hasNext, false);

  const empty = paginateRecords([], 1, 10);
  assert.deepEqual(empty.rows, []);
  assert.deepEqual(empty.pageInfo, {
    page: 1,
    requestedPage: 1,
    pageSize: 10,
    totalItems: 0,
    totalPages: 1,
    startIndex: 0,
    endIndex: 0,
    startOffset: 0,
    endOffset: 0,
    hasPrevious: false,
    hasNext: false,
    clamped: false,
  });
  const emptyHigh = paginateRecords([], 5, 10);
  assert.equal(emptyHigh.pageInfo.page, 1);
  assert.equal(emptyHigh.pageInfo.requestedPage, 5);
  assert.equal(emptyHigh.pageInfo.clamped, true);

  // 末页被删空：原第 3 页只剩 12 条时夹取到第 2 页；全删空后回到第 1 页空态。
  const shrunk = paginateRecords(rows.slice(0, 12), 3, 10);
  assert.equal(shrunk.pageInfo.page, 2);
  assert.equal(shrunk.pageInfo.clamped, true);
  assert.deepEqual([shrunk.pageInfo.startOffset, shrunk.pageInfo.endOffset], [11, 12]);
  const deleted = paginateRecords([], 3, 10);
  assert.equal(deleted.pageInfo.page, 1);
  assert.equal(deleted.pageInfo.clamped, true);
  assert.deepEqual(deleted.rows, []);
});

test("分页坏值：非法页码/页容量回退默认值并报告 issue", () => {
  const rows = numberedRows(5);
  for (const badPage of [0, -1, 1.5, Number.NaN]) {
    const result = paginateRecords(rows, badPage, 10);
    assert.equal(result.pageInfo.page, 1);
    assert.equal(result.pageInfo.requestedPage, 1);
    assert.equal(result.pageInfo.pageSize, 10);
    assert.deepEqual(codes(result.issues), ["INVALID_PAGE"]);
  }
  for (const badSize of [0, -3, 2.5, PIPELINE_MAX_PAGE_SIZE + 1, Number.NaN]) {
    const result = paginateRecords(rows, 2, badSize);
    assert.equal(result.pageInfo.pageSize, PIPELINE_DEFAULT_PAGE_SIZE);
    assert.equal(result.pageInfo.page, 1);
    assert.deepEqual(codes(result.issues), ["INVALID_PAGE_SIZE"]);
  }
  const both = paginateRecords(rows, 0, 0);
  assert.deepEqual(codes(both.issues), ["INVALID_PAGE", "INVALID_PAGE_SIZE"]);
  assert.equal(both.pageInfo.pageSize, PIPELINE_DEFAULT_PAGE_SIZE);
});

// ---------------------------------------------------------------------------
// Integration / common result set / performance
// ---------------------------------------------------------------------------

function integrationRows(count: number): PipelineRecord[] {
  const statuses = ["todo", "doing", "done"];
  return Array.from({ length: count }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    const month = String((index % 9) + 1).padStart(2, "0");
    return makeRow(`r${String(index).padStart(3, "0")}.md`, {
      status: statuses[index % statuses.length],
      priority: `P${index % 4}`,
      estimate_min: index + 1,
      due: `2026-${month}-${day}`,
      owner: `owner-${index % 5}`,
      authors: index % 2 === 0 ? ["frontend", "urgent"] : ["backend"],
    });
  });
}

test("完整管线 filter → sort → paginate：表格与卡片消费同一结果集", () => {
  const rows = integrationRows(45);
  const filters: PipelineFilterCondition[] = [
    { fieldId: "status", operator: "in", value: ["todo", "done"] },
    { fieldId: "estimate_min", operator: ">=", value: 5 },
  ];
  const sort: PipelineSortKey[] = [
    { fieldId: "estimate_min", dir: "desc" },
    { fieldId: "due", dir: "asc" },
  ];
  const result = runQueryPipeline(rows, { filters, sort, page: 2, pageSize: 4 });

  const expectedMatched = rows.filter((row) => {
    const values = row.values ?? {};
    const status = values["status"];
    const estimate = values["estimate_min"];
    return (
      (status === "todo" || status === "done") &&
      typeof estimate === "number" &&
      estimate >= 5
    );
  });
  assert.equal(result.inputCount, 45);
  assert.equal(result.matchedCount, expectedMatched.length);
  assert.equal(result.pageInfo.totalItems, expectedMatched.length);
  assert.equal(result.pageInfo.totalPages, Math.ceil(expectedMatched.length / 4));
  assert.equal(result.pageInfo.page, 2);
  assert.equal(result.pageInfo.startOffset, 5);
  assert.equal(result.pageInfo.endOffset, 8);
  assert.equal(result.rows.length, 4);
  assert.deepEqual(result.issues, []);

  // 排序主键 estimate 降序，且每行都是原始对象（表格与卡片共用同一行集合）。
  const estimates = result.rows.map((row) => row.values?.["estimate_min"] as number);
  assert.deepEqual(estimates, [...estimates].sort((a, b) => b - a));
  for (const row of result.rows) {
    assert.ok(rows.includes(row));
  }

  // 相同输入/条件/排序得到相同顺序（分页只截取，不影响未分页顺序）。
  const full = runQueryPipeline(rows, { filters, sort, page: 1, pageSize: 1000 });
  const second = runQueryPipeline(rows, { filters, sort, page: 1, pageSize: 1000 });
  assert.deepEqual(paths(second.rows), paths(full.rows));
  assert.equal(full.rows.length, expectedMatched.length);

  // 越界页在完整管线中夹取到末页。
  const beyond = runQueryPipeline(rows, { filters, sort, page: 999, pageSize: 4 });
  assert.equal(beyond.pageInfo.page, beyond.pageInfo.totalPages);
  assert.equal(beyond.pageInfo.clamped, true);
});

test("完整管线空结果与清除条件的组合", () => {
  const rows = integrationRows(10);
  const empty = runQueryPipeline(rows, {
    filters: [{ fieldId: "owner", operator: "=", value: "nobody" }],
    sort: [{ fieldId: "estimate_min", dir: "desc" }],
    page: 3,
    pageSize: 4,
  });
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.matchedCount, 0);
  assert.equal(empty.pageInfo.totalItems, 0);
  assert.equal(empty.pageInfo.totalPages, 1);
  assert.equal(empty.pageInfo.page, 1);
  assert.equal(empty.pageInfo.clamped, true);

  const cleared = runQueryPipeline(rows, { filters: [], sort: [] });
  assert.deepEqual(paths(cleared.rows), paths(rows));
  assert.equal(cleared.matchedCount, rows.length);
});

test("性能：25,000 条任务、3 个筛选条件、2 个排序键与分页在预算内完成", () => {
  const rows = numberedRows(25_000, "perf-");
  const filters: PipelineFilterCondition[] = [
    { fieldId: "status", operator: "in", value: ["todo", "doing"] },
    { fieldId: "priority", operator: "!=", value: "P3" },
    { fieldId: "estimate_min", operator: ">=", value: 10_000 },
  ];
  const sort: PipelineSortKey[] = [
    { fieldId: "due", dir: "asc" },
    { fieldId: "owner", dir: "asc" },
  ];
  // 给性能语料补上枚举/日期/文本字段，保持与真实表格行相同形状。
  const corpus: PipelineRecord[] = rows.map((row, index) => ({
    path: row.path,
    values: {
      ...row.values,
      status: index % 3 === 0 ? "todo" : index % 3 === 1 ? "doing" : "blocked",
      priority: `P${index % 4}`,
      due: `2026-${String((index % 12) + 1).padStart(2, "0")}-${String((index % 28) + 1).padStart(2, "0")}`,
      owner: `owner-${index % 17}`,
    },
  }));
  const enums = createDefaultEnumCatalog();

  const started = performance.now();
  const result = runQueryPipeline(corpus, {
    filters,
    sort,
    page: 5,
    pageSize: 100,
    enums,
  });
  const elapsed = performance.now() - started;
  console.log(
    `[perf] rows=25000 matched=${result.matchedCount} page=${result.pageInfo.page}/${result.pageInfo.totalPages} elapsedMs=${elapsed.toFixed(1)}`,
  );
  assert.equal(result.inputCount, 25_000);
  assert.ok(result.matchedCount > 1000, "性能语料应有足够匹配行");
  assert.equal(result.rows.length, 100);
  assert.equal(result.pageInfo.page, 5);
  assert.equal(result.pageInfo.startOffset, 401);
  assert.deepEqual(result.issues, []);
  assert.ok(elapsed < 2000, `25k 管线耗时 ${elapsed.toFixed(1)}ms 超出 2000ms 预算`);
});
