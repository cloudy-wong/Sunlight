import assert from "node:assert/strict";
import test from "node:test";
import { parseYaml, stringifyYaml } from "obsidian";
import {
  CORE_FIELD_CATALOG,
  CORE_FIELD_DEFINITIONS,
  FieldDefinitionError,
  FieldRegistry,
  createFieldRegistry,
  formatFieldValue,
  operatorsForType,
  readFieldValue,
  type FieldDefinitionErrorCode,
} from "../../src/core/fields";
import { FIELD_TYPES, parseQuery } from "../../src/core/query/parser";
import { evaluateQuery } from "../../src/core/query/evaluate";
import { VaultIndex, type VaultIndexSource } from "../../src/core/index/vault-index";
import { yamlScalar } from "../../src/core/yaml/scalar";

function expectFieldError(action: () => unknown, code: FieldDefinitionErrorCode): void {
  assert.throws(action, (error: unknown) => error instanceof FieldDefinitionError && error.code === code);
}

test("核心字段元数据完整且查询层只读同一份目录", () => {
  const registry = createFieldRegistry();
  assert.equal(registry.list().length, CORE_FIELD_DEFINITIONS.length);
  assert.equal(Object.keys(FIELD_TYPES).length, registry.list().length);

  for (const definition of registry.list()) {
    assert.equal(FIELD_TYPES[definition.key], definition.type, `${definition.key} 类型应与兼容表一致`);
    assert.equal(definition.custom, false);
    assert.ok(definition.label.trim().length > 0, `${definition.key} 应有标签`);
    assert.ok(definition.operators.length > 0, `${definition.key} 应有操作符`);
    assert.deepEqual(definition.operators, operatorsForType(definition.type));
    assert.ok(definition.comparator.length > 0);
    assert.ok(definition.formatter.length > 0);
    for (const capability of Object.values(definition.capabilities)) {
      assert.equal(typeof capability, "boolean");
    }
  }

  const status = registry.get("status");
  assert.equal(status?.label, "状态");
  assert.equal(status?.formatter, "text");
  assert.ok(registry.fieldsFor("column").some((field) => field.key === "status"));
  assert.ok(registry.fieldsFor("filter").some((field) => field.key === "status"));
  assert.ok(registry.fieldsFor("sort").some((field) => field.key === "status"));
  assert.ok(registry.fieldsFor("sum").some((field) => field.key === "estimate_min"));
  assert.ok(!registry.fieldsFor("sum").some((field) => field.key === "status"));

  // 文件伪字段与只读系统字段可见，但不可在表单编辑。
  assert.equal(registry.get("file.path")?.capabilities.edit, false);
  assert.equal(registry.get("created")?.capabilities.edit, false);
  // 核心目录是只读的，任何调用方都不能在运行中偷换核心字段。
  expectFieldError(
    () => CORE_FIELD_CATALOG.register({ key: "status", label: "重复", type: "string" }),
    "READ_ONLY",
  );
});

test("动态注册中文/随机 key 后无需修改查询层即可筛选、排序和展示", () => {
  const registry = createFieldRegistry({
    definitions: [
      { key: "客户等级", label: "客户等级", type: "string" },
      { key: "custom_score_7x", label: "自定义评分", type: "number" },
      { key: "验收日期_ab12", label: "验收日期", type: "date" },
    ],
  });

  assert.equal(registry.get("客户等级")?.custom, true);
  assert.deepEqual(
    registry.fieldsFor("column").filter((field) => field.custom).map((field) => field.key),
    ["客户等级", "custom_score_7x", "验收日期_ab12"],
  );
  assert.deepEqual(
    registry.fieldsFor("filter").filter((field) => field.custom).map((field) => field.key),
    ["客户等级", "custom_score_7x", "验收日期_ab12"],
  );
  assert.deepEqual(
    registry.fieldsFor("sort").filter((field) => field.custom).map((field) => field.key),
    ["客户等级", "custom_score_7x", "验收日期_ab12"],
  );
  assert.ok(registry.fieldsFor("sum").some((field) => field.key === "custom_score_7x"));

  const snapshots: Record<string, Record<string, unknown>> = {
    "tasks/a.md": { 客户等级: "重点", custom_score_7x: 5, 验收日期_ab12: "2026-12-20", status: "doing" },
    "tasks/b.md": { 客户等级: "重点", custom_score_7x: 4.5, 验收日期_ab12: "2027-01-02", status: "doing" },
    "tasks/c.md": { 客户等级: "普通", custom_score_7x: 9, 验收日期_ab12: "2025-05-01", status: "doing" },
  };
  const source: VaultIndexSource = {
    listPaths: () => Object.keys(snapshots),
    load: (path) => {
      const frontmatter = snapshots[path];
      return frontmatter === undefined ? null : { frontmatter, bad: false };
    },
  };
  const index = new VaultIndex({ source });
  index.rebuild();

  const query = [
    'from "tasks"',
    'where 客户等级 = "重点" and custom_score_7x >= 4.5',
    "sort 验收日期_ab12 desc",
    "limit 10",
  ].join("\n");
  const result = evaluateQuery(query, index, 1, { registry });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.rows.map((row) => row.path), ["tasks/b.md", "tasks/a.md"]);

  // 同一个 key 在内置目录中仍是未知字段，证明没有偷偷写进全局硬编码表。
  const builtinOnly = parseQuery('from "tasks"\nwhere 客户等级 = "重点"');
  assert.ok("error" in builtinOnly);
  assert.equal(builtinOnly.error.code, "Q001");
  // 原有核心字段查询行为不变。
  const coreResult = evaluateQuery('from "tasks"\nwhere status = "doing"\nsort file.path asc', index);
  assert.equal(coreResult.error, undefined);
  assert.equal(coreResult.rows.length, 3);
});

test("字段定义校验拒绝空/非法/保留/重复 key 与错误能力", () => {
  const registry = new FieldRegistry({ includeCore: true });
  expectFieldError(() => registry.register({ key: "", label: "空", type: "string" }), "EMPTY_KEY");
  expectFieldError(() => registry.register({ key: "   ", label: "空", type: "string" }), "EMPTY_KEY");
  expectFieldError(() => registry.register({ key: " status", label: "空白", type: "string" }), "INVALID_KEY");
  expectFieldError(() => registry.register({ key: "123abc", label: "数字开头", type: "string" }), "INVALID_KEY");
  expectFieldError(() => registry.register({ key: "客户 等级", label: "空格", type: "string" }), "INVALID_KEY");
  expectFieldError(() => registry.register({ key: "a:b", label: "冒号", type: "string" }), "INVALID_KEY");
  expectFieldError(() => registry.register({ key: "file.custom", label: "保留前缀", type: "string" }), "RESERVED_KEY");
  expectFieldError(() => registry.register({ key: "and", label: "关键字", type: "string" }), "RESERVED_KEY");
  expectFieldError(() => registry.register({ key: "status", label: "重复核心", type: "string" }), "DUPLICATE_KEY");
  expectFieldError(
    () => {
      registry.register({ key: "custom_same", label: "自定义", type: "string" });
      registry.register({ key: "custom_same", label: "自定义二", type: "string" });
    },
    "DUPLICATE_KEY",
  );
  expectFieldError(() => registry.register({ key: "custom_label", label: " ", type: "string" }), "EMPTY_LABEL");
  expectFieldError(
    () => registry.register({ key: "custom_type", label: "类型", type: "boolean" as never }),
    "INVALID_TYPE",
  );
  expectFieldError(
    () => registry.register({ key: "custom_op", label: "操作符", type: "number", operators: ["contains"] }),
    "INVALID_OPERATOR",
  );
  expectFieldError(
    () => registry.register({ key: "custom_cmp", label: "比较器", type: "string", comparator: "number" }),
    "INVALID_COMPARATOR",
  );
  expectFieldError(
    () => registry.register({ key: "custom_fmt", label: "格式化器", type: "string", formatter: "number" }),
    "INVALID_FORMATTER",
  );
  expectFieldError(
    () => registry.register({ key: "custom_cap", label: "能力", type: "string", capabilities: { bogus: true } as never }),
    "INVALID_CAPABILITY",
  );
  // 非法定义不应留在注册表中。
  for (const key of ["", "123abc", "custom_type", "custom_op", "custom_cmp", "custom_fmt", "custom_cap"]) {
    assert.equal(registry.has(key), false);
  }
});

test("缺失字段与未知值读取宽容，不写回也不替换默认值", () => {
  const registry = createFieldRegistry({
    definitions: [
      { key: "客户等级", label: "客户等级", type: "string" },
      { key: "custom_tags_2", label: "自定义标签", type: "string[]" },
    ],
  });
  const level = registry.get("客户等级");
  const tags = registry.get("custom_tags_2");
  assert.ok(level !== undefined && tags !== undefined);

  const frontmatter = { status: "doing", 客户等级: "未定义的新档位", unknown_future_key: { nested: [1, 2] } };
  const snapshot = JSON.stringify(frontmatter);
  const found = readFieldValue(frontmatter, level);
  assert.equal(found.present, true);
  assert.equal(found.value, "未定义的新档位");
  assert.equal(formatFieldValue(level, found.value), "未定义的新档位");

  const missing = readFieldValue(frontmatter, tags);
  assert.equal(missing.present, false);
  assert.equal(missing.value, undefined);
  assert.equal(formatFieldValue(tags, missing.value), "");
  assert.equal(formatFieldValue(tags, ["加急", "老客户"]), "加急, 老客户");
  assert.equal(readFieldValue(null, level).present, false);
  assert.deepEqual(frontmatter, JSON.parse(snapshot));
});

test("自定义 key 的 YAML 序列化保真且未知字段不被丢弃", () => {
  const registry = createFieldRegistry({
    definitions: [
      { key: "客户等级", label: "客户等级", type: "string" },
      { key: "custom_score_7x", label: "自定义评分", type: "number" },
      { key: "验收日期_ab12", label: "验收日期", type: "date" },
    ],
  });
  assert.ok(registry.has("验收日期_ab12"));

  const original = {
    客户等级: '重点: "A" #1',
    custom_score_7x: 4.5,
    验收日期_ab12: "2026-12-21",
    unknown_payload: "保留原样",
    status: "doing",
  };
  const yaml = [
    `客户等级: ${yamlScalar(original.客户等级)}`,
    `custom_score_7x: ${yamlScalar(original.custom_score_7x)}`,
    `验收日期_ab12: ${yamlScalar(original["验收日期_ab12"])}`,
    `unknown_payload: ${yamlScalar(original.unknown_payload)}`,
    `status: ${yamlScalar(original.status)}`,
  ].join("\n");
  const parsed = parseYaml(yaml) as Record<string, unknown>;
  assert.deepEqual(parsed, original);

  const reserialized = parseYaml(stringifyYaml(parsed)) as Record<string, unknown>;
  assert.deepEqual(reserialized, original);
  assert.equal((reserialized["客户等级"]), '重点: "A" #1');
});
