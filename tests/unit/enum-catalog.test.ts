import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_ENUM_DEFINITIONS,
  DEFAULT_PRIORITY_ENUM,
  DEFAULT_STATUS_ENUM,
  EnumCatalog,
  EnumDefinitionError,
  cloneEnumDefinition,
  createDefaultEnumCatalog,
  validateEnumDefinition,
  type EnumErrorCode,
} from "../../src/core/enums";

function expectEnumError(action: () => unknown, code: EnumErrorCode): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof EnumDefinitionError, "应抛出 EnumDefinitionError");
    assert.equal(error.code, code);
    return true;
  });
}

test("默认目录保留状态五值与优先级四值的稳定原值、顺序、标签与符号", () => {
  const catalog = EnumCatalog.default();
  assert.equal(catalog.size, 2);
  assert.equal(catalog.get("status")?.label, "状态");
  assert.equal(catalog.get("priority")?.label, "优先级");
  assert.equal(catalog.byField("status")?.id, "status");
  assert.equal(catalog.byField("priority")?.id, "priority");
  assert.deepEqual(
    catalog.options("status").map((item) => [item.value, item.label, item.configured]),
    [
      ["todo", "待办", true],
      ["doing", "进行中", true],
      ["blocked", "阻塞", true],
      ["done", "已完成", true],
      ["cancelled", "已取消", true],
    ],
  );
  assert.deepEqual(
    catalog.options("priority").map((item) => item.value),
    ["P0", "P1", "P2", "P3"],
  );
  assert.deepEqual(catalog.get("status")?.values.map((item) => item.value), ["todo", "doing", "blocked", "done", "cancelled"]);
  assert.deepEqual(catalog.get("priority")?.values.map((item) => item.value), ["P0", "P1", "P2", "P3"]);
  assert.equal(catalog.get("status")?.displayMode, "text");
  assert.equal(catalog.getValue("status", "done")?.symbols?.icon, "check");
  // 每次创建的默认目录互不共享对象；定义与定义列表都被冻结。
  const second = createDefaultEnumCatalog();
  assert.notEqual(catalog, second);
  assert.ok(Object.isFrozen(catalog.definitions));
  assert.ok(Object.isFrozen(catalog.get("status")));
  assert.ok(Object.isFrozen(catalog.get("status")?.values));
  assert.deepEqual(cloneEnumDefinition(DEFAULT_PRIORITY_ENUM), cloneEnumDefinition(DEFAULT_ENUM_DEFINITIONS[1]!));
  assert.equal(DEFAULT_STATUS_ENUM.id, "status");
});

test("增删值与重置只改变配置；未知或已删除的在用值仍出现在选项中", () => {
  const taskFrontmatter = { status: "done", priority: "P1", title: "保持原样" };
  const beforeTask = JSON.stringify(taskFrontmatter);
  const defaultCatalog = EnumCatalog.default();

  const added = defaultCatalog.addValue("status", {
    value: "archived",
    label: "已归档",
    symbols: { emoji: "📦", icon: "archive", custom: "ARC" },
  });
  assert.ok(!defaultCatalog.has("archived"));
  assert.deepEqual(added.options("status").map((item) => item.value), [
    "todo",
    "doing",
    "blocked",
    "done",
    "cancelled",
    "archived",
  ]);
  assert.equal(added.options("status").at(-1)?.label, "已归档");

  // 删除 done 定义：配置中不再有 done，但传进来的在用值 done 不能被吞掉。
  const removed = added.removeValue("status", "done");
  assert.equal(removed.getValue("status", "done"), undefined);
  assert.deepEqual(
    removed.options("status", ["done", "legacy", "done", "", "todo"]).map((item) => [item.value, item.label, item.configured]),
    [
      ["todo", "待办", true],
      ["doing", "进行中", true],
      ["blocked", "阻塞", true],
      ["cancelled", "已取消", true],
      ["archived", "已归档", true],
      ["done", "done", false],
      ["legacy", "legacy", false],
    ],
  );

  // 重置：配置回默认种子，任务对象一字节未变。
  const reset = removed.reset();
  assert.deepEqual(reset.options("status").map((item) => item.value), ["todo", "doing", "blocked", "done", "cancelled"]);
  assert.equal(reset.getValue("status", "archived"), undefined);
  assert.equal(JSON.stringify(taskFrontmatter), beforeTask);

  // 重置前的快照可恢复自定义配置（恢复路径）。
  const snapshot = removed.snapshot();
  const restored = EnumCatalog.fromSnapshot(JSON.parse(JSON.stringify(snapshot)) as unknown);
  assert.deepEqual(restored.options("status").map((item) => item.value), [
    "todo",
    "doing",
    "blocked",
    "cancelled",
    "archived",
  ]);
  assert.equal(restored.getValue("status", "archived")?.label, "已归档");
  assert.equal(JSON.stringify(taskFrontmatter), beforeTask);

  // 删除整个枚举也只改配置。
  const withoutStatus = reset.withoutEnum("status");
  assert.equal(withoutStatus.has("status"), false);
  assert.ok(withoutStatus.has("priority"));
  expectEnumError(() => withoutStatus.options("status"), "UNKNOWN_ENUM");
  expectEnumError(() => reset.withoutEnum("missing"), "UNKNOWN_ENUM");
});

test("修改值只允许标签/符号，稳定原值不可变", () => {
  const base = EnumCatalog.default();
  const edited = base.updateValue("status", "done", {
    label: "  搞定  ",
    symbols: { emoji: "🏁", icon: "flag", custom: "OK" },
  });
  const done = edited.getValue("status", "done");
  assert.equal(done?.value, "done");
  assert.equal(done?.label, "搞定");
  assert.deepEqual(done?.symbols, { emoji: "🏁", icon: "flag", custom: "OK" });
  assert.equal(base.getValue("status", "done")?.label, "已完成");

  // 不给 symbols 的补丁保留既有符号。
  const relabeled = edited.updateValue("status", "done", { label: "完成" });
  assert.deepEqual(relabeled.getValue("status", "done")?.symbols, { emoji: "🏁", icon: "flag", custom: "OK" });

  expectEnumError(
    () => base.updateValue("status", "done", { value: "finished" }),
    "ENUM_VALUE_IMMUTABLE",
  );
  expectEnumError(() => base.updateValue("status", "missing", { label: "x" }), "UNKNOWN_VALUE");
  expectEnumError(() => base.updateValue("missing", "done", { label: "x" }), "UNKNOWN_ENUM");
  assert.equal(base.updateValue("status", "done", { value: "done" }).getValue("status", "done")?.label, "已完成");
  expectEnumError(() => base.updateValue("status", "done", { label: " " }), "INVALID_VALUE_LABEL");
  expectEnumError(() => base.updateValue("status", "done", { symbols: { icon: 3 } }), "INVALID_SYMBOL");
  expectEnumError(() => base.updateValue("status", "done", { extra: true }), "INVALID_VALUE");
});

test("重排、显示模式、标签与字段映射可以修改但必须保持有效", () => {
  const base = EnumCatalog.default();
  const reordered = base.reorderValues("status", ["done", "todo", "doing", "blocked", "cancelled"]);
  assert.deepEqual(reordered.options("status").map((item) => item.value), ["done", "todo", "doing", "blocked", "cancelled"]);
  assert.deepEqual(base.options("status").map((item) => item.value), ["todo", "doing", "blocked", "done", "cancelled"]);

  expectEnumError(() => base.reorderValues("status", ["done", "todo"]), "INVALID_ORDER");
  expectEnumError(
    () => base.reorderValues("status", ["done", "todo", "doing", "blocked", "legacy"]),
    "INVALID_ORDER",
  );
  expectEnumError(
    () => base.reorderValues("status", ["done", "done", "doing", "blocked", "cancelled"]),
    "INVALID_ORDER",
  );
  expectEnumError(() => base.reorderValues("missing", ["todo"]), "UNKNOWN_ENUM");

  assert.equal(base.setDisplayMode("status", "icon").get("status")?.displayMode, "icon");
  expectEnumError(() => base.setDisplayMode("status", "html"), "INVALID_DISPLAY_MODE");
  assert.equal(base.setLabel("status", "阶段").get("status")?.label, "阶段");
  assert.equal(base.get("status")?.label, "状态");
  expectEnumError(() => base.setLabel("status", ""), "INVALID_ENUM_LABEL");

  // 新增独立枚举 / 替换字段；id 与 field 冲突都要拒绝。
  const withPriority = base.addValue("priority", { value: "P4", label: "最低" });
  assert.deepEqual(withPriority.options("priority").map((item) => item.value), ["P0", "P1", "P2", "P3", "P4"]);
  expectEnumError(() => base.addValue("priority", { value: "P3", label: "重复" }), "DUPLICATE_VALUE");
  expectEnumError(() => base.addValue("missing", { value: "x", label: "x" }), "UNKNOWN_ENUM");
  expectEnumError(
    () => base.withDefinition({ ...DEFAULT_STATUS_ENUM, field: "priority" }),
    "DUPLICATE_ENUM_FIELD",
  );
  const custom = base.withDefinition({ id: "mood", field: "mood", label: "心情", displayMode: "emoji", values: [{ value: "happy", label: "开心" }] });
  assert.equal(custom.byField("mood")?.id, "mood");
  assert.equal(custom.size, 3);
});

test("校验拒绝坏定义，并归一/隔离外部输入", () => {
  const valid = validateEnumDefinition({
    id: "kind",
    field: "kind",
    label: "  类型  ",
    displayMode: "custom",
    values: [
      {
        value: "alpha",
        label: "  Alpha  ",
        symbols: { text: " A ", emoji: "", icon: "check", custom: " 自定义 " },
      },
    ],
  });
  assert.equal(valid.label, "类型");
  assert.deepEqual(valid.values[0], {
    value: "alpha",
    label: "Alpha",
    symbols: { text: "A", icon: "check", custom: "自定义" },
  });

  // 空符号归一为未配置；只有空符号时 symbols 被省略。
  const onlyEmpty = validateEnumDefinition({
    id: "kind",
    field: "kind",
    label: "类型",
    displayMode: "text",
    values: [{ value: "alpha", label: "Alpha", symbols: { text: "  " } }],
  });
  assert.equal(onlyEmpty.values[0]?.symbols, undefined);

  const cases: Array<[unknown, EnumErrorCode]> = [
    [{ ...DEFAULT_STATUS_ENUM, id: "123bad" }, "INVALID_ENUM_ID"],
    [{ ...DEFAULT_STATUS_ENUM, id: "" }, "INVALID_ENUM_ID"],
    [{ ...DEFAULT_STATUS_ENUM, field: "" }, "INVALID_ENUM_FIELD"],
    [{ ...DEFAULT_STATUS_ENUM, field: " status " }, "INVALID_ENUM_FIELD"],
    [{ ...DEFAULT_STATUS_ENUM, field: "bad\nfield" }, "INVALID_ENUM_FIELD"],
    [{ ...DEFAULT_STATUS_ENUM, label: "  " }, "INVALID_ENUM_LABEL"],
    [{ ...DEFAULT_STATUS_ENUM, displayMode: "svg" }, "INVALID_DISPLAY_MODE"],
    [{ ...DEFAULT_STATUS_ENUM, values: [] }, "EMPTY_VALUES"],
    [{ ...DEFAULT_STATUS_ENUM, values: [{ value: " x", label: "x" }] }, "INVALID_VALUE"],
    [{ ...DEFAULT_STATUS_ENUM, values: [{ value: "", label: "x" }] }, "INVALID_VALUE"],
    [{ ...DEFAULT_STATUS_ENUM, values: [{ value: "x", label: "x" }, { value: "x", label: "y" }] }, "DUPLICATE_VALUE"],
    [{ ...DEFAULT_STATUS_ENUM, values: [{ value: "x", label: "x", symbols: { text: 1 } }] }, "INVALID_SYMBOL"],
    [{ ...DEFAULT_STATUS_ENUM, values: [{ value: "x", label: "x", symbols: { svg: "x" } }] }, "INVALID_SYMBOL"],
    [{ ...DEFAULT_STATUS_ENUM, values: [{ value: "x", label: "x", symbols: { custom: "bad\nline" } }] }, "INVALID_SYMBOL"],
    [{ ...DEFAULT_STATUS_ENUM, values: [{ value: "x", label: "x", symbols: { custom: "a".repeat(65) } }] }, "INVALID_SYMBOL"],
  ];
  for (const [input, code] of cases) {
    expectEnumError(() => validateEnumDefinition(input), code);
  }

  // 创建隔离：构造后改原始对象不影响目录，取出的定义不可变。
  const source = cloneEnumDefinition(DEFAULT_STATUS_ENUM);
  const catalog = EnumCatalog.create([source]);
  source.label = "被改";
  source.values[0]!.label = "被改";
  assert.equal(catalog.get("status")?.label, "状态");
  assert.equal(catalog.get("status")?.values[0]?.label, "待办");
  assert.ok(Object.isFrozen(catalog.get("status")?.values[0]));
  assert.ok(Object.isFrozen(catalog.get("status")?.values[0]?.symbols));

  // 快照是分离的普通对象，改快照不影响目录；坏快照拒绝。
  const snapshot = catalog.snapshot();
  snapshot.enums[0]!.values[0]!.label = "快照被改";
  assert.equal(catalog.get("status")?.values[0]?.label, "待办");
  expectEnumError(() => EnumCatalog.fromSnapshot({ version: 2, enums: [] }), "INVALID_SNAPSHOT");
  expectEnumError(() => EnumCatalog.fromSnapshot({ version: 0, enums: [] }), "INVALID_SNAPSHOT");
  expectEnumError(() => EnumCatalog.fromSnapshot(null), "INVALID_SNAPSHOT");

  // create 重复 id / 重复 field。
  expectEnumError(() => EnumCatalog.create([DEFAULT_STATUS_ENUM, DEFAULT_STATUS_ENUM]), "DUPLICATE_ENUM_ID");
  expectEnumError(
    () => EnumCatalog.create([DEFAULT_STATUS_ENUM, { ...DEFAULT_STATUS_ENUM, id: "other" }]),
    "DUPLICATE_ENUM_FIELD",
  );

  // 删除最后一个值被拒绝，且不产生空枚举。
  const single = EnumCatalog.create([valid]);
  expectEnumError(() => single.removeValue("kind", "alpha"), "EMPTY_VALUES");
  assert.equal(single.get("kind")?.values.length, 1);
  expectEnumError(() => single.removeValue("kind", "unknown"), "UNKNOWN_VALUE");
});
