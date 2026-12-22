import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PRIORITY_ENUM,
  DEFAULT_STATUS_ENUM,
  EnumCatalog,
  createIconAvailabilityChecker,
  escapeEnumHtml,
  isValidEnumIconName,
  renderEnumSymbolHtml,
  resolveEnumSymbol,
  type EnumDefinition,
  type EnumSymbolMode,
  type EnumValueDefinition,
} from "../../src/core/enums";

function defaultDef(id: string): EnumDefinition {
  const def = EnumCatalog.default().get(id);
  assert.ok(def, "默认枚举 " + id + " 应存在");
  return def;
}

test("四种符号模式解析默认种子并保持统一可访问名称", () => {
  const status = defaultDef("status");
  const priority = defaultDef("priority");

  const text = resolveEnumSymbol(status, "todo");
  assert.deepEqual(
    { kind: text.kind, content: text.content, fallback: text.fallback, mode: text.mode, aria: text.accessibleLabel },
    { kind: "text", content: "待办", fallback: false, mode: "text", aria: "状态：待办" },
  );

  const emoji = resolveEnumSymbol(status, "todo", { mode: "emoji" });
  assert.deepEqual([emoji.kind, emoji.content, emoji.fallback], ["emoji", "⬜", false]);
  const icon = resolveEnumSymbol(status, "todo", { mode: "icon" });
  assert.deepEqual([icon.kind, icon.content, icon.iconId, icon.fallback], ["icon", "circle", "circle", false]);
  const custom = resolveEnumSymbol(status, "todo", { mode: "custom" });
  assert.deepEqual([custom.kind, custom.content, custom.fallback], ["custom", "TODO", false]);
  for (const resolution of [text, emoji, icon, custom]) {
    assert.equal(resolution.accessibleLabel, "状态：待办");
    assert.equal(resolution.label, "待办");
    assert.equal(resolution.rawValue, "todo");
  }

  assert.equal(resolveEnumSymbol(priority, "P0").content, "P0 紧急");
  assert.equal(resolveEnumSymbol(priority, "P0").accessibleLabel, "优先级：P0 紧急");
  assert.equal(resolveEnumSymbol(priority, "P3", { mode: "emoji" }).content, "⬇️");
  assert.equal(resolveEnumSymbol(priority, "P3", { mode: "icon" }).iconId, "arrow-down");

  // 默认种子的 icon 都能被可用性探针接受；不依赖颜色，可访问名称随模式保持一致。
  const availableIcons = [
    "circle",
    "loader",
    "ban",
    "check",
    "x",
    "flame",
    "arrow-up",
    "minus",
    "arrow-down",
  ];
  const exists = createIconAvailabilityChecker(availableIcons);
  assert.equal(exists("check"), true);
  assert.equal(exists("missing"), false);
  for (const def of [status, priority]) {
    for (const item of def.values) {
      const resolved = resolveEnumSymbol(def, item.value, { mode: "icon", iconExists: exists });
      assert.equal(resolved.fallback, false, def.id + "/" + item.value + " 的默认图标应可用");
      assert.equal(resolved.kind, "icon");
    }
  }
});

test("未知、已删除或空值仍可见且回退到可读标签，不抛错", () => {
  const status = defaultDef("status");
  const unknown = resolveEnumSymbol(status, "archived");
  assert.equal(unknown.fallback, true);
  assert.equal(unknown.fallbackReason, "unknown-value");
  assert.equal(unknown.kind, "text");
  assert.equal(unknown.content, "archived");
  assert.equal(unknown.label, "archived");
  assert.equal(unknown.accessibleLabel, "状态：archived");

  assert.equal(resolveEnumSymbol(status, "archived", { mode: "icon" }).content, "archived");
  assert.equal(resolveEnumSymbol(status, "archived", { mode: "emoji" }).fallback, true);
  assert.equal(resolveEnumSymbol(status, "archived", { mode: "custom" }).kind, "text");

  const empty = resolveEnumSymbol(status, null);
  assert.equal(empty.fallbackReason, "unknown-value");
  assert.equal(empty.content, "（空值）");
  assert.equal(empty.label, "（空值）");
  assert.equal(resolveEnumSymbol(status, "   ").content, "（空值）");
  assert.equal(resolveEnumSymbol(status, { nope: true }).content, "（空值）");

  // 定义删除值后：解析层仍能显示原值（不空白、不抛错）。
  const removed = EnumCatalog.default().removeValue("status", "done");
  const doneDef = removed.get("status");
  assert.ok(doneDef);
  const removedDone = resolveEnumSymbol(doneDef, "done");
  assert.equal(removedDone.fallback, true);
  assert.equal(removedDone.content, "done");
  assert.equal(removedDone.accessibleLabel, "状态：done");
});

test("空符号、缺失符号、无效/不可用图标与非法模式一律回退到标签", () => {
  const value = (raw: string, label: string, symbols?: EnumValueDefinition["symbols"]): EnumValueDefinition =>
    symbols === undefined ? { value: raw, label } : { value: raw, label, symbols };
  const def: EnumDefinition = {
    id: "stage",
    field: "stage",
    label: "阶段",
    displayMode: "text",
    values: [
      value("a", "阶段甲"),
      value("b", "阶段乙", { text: "", emoji: "  ", icon: "", custom: "" }),
      value("c", "阶段丙", { text: "丙", emoji: "🔧", icon: "Bad_Icon", custom: "自定义" }),
      value("d", "阶段丁", { icon: "<svg onload=alert(1)>", custom: "<b>丁</b>" }),
      value("e", "阶段戊", { icon: "check" }),
    ],
  };

  for (const mode of ["text", "emoji", "icon", "custom"] as const) {
    const item = def.values[0]!;
    const resolution = resolveEnumSymbol(def, item.value, { mode });
    assert.equal(resolution.fallback, true);
    assert.equal(resolution.fallbackReason, "missing-symbol");
    assert.equal(resolution.kind, "text");
    assert.equal(resolution.content, "阶段甲");
    assert.equal(resolution.accessibleLabel, "阶段：阶段甲");
  }

  const emptyIcon = resolveEnumSymbol(def, "b", { mode: "icon" });
  assert.equal(emptyIcon.fallbackReason, "empty-symbol");
  assert.equal(emptyIcon.content, "阶段乙");
  assert.equal(resolveEnumSymbol(def, "b", { mode: "text" }).fallbackReason, "empty-symbol");
  assert.equal(resolveEnumSymbol(def, "b", { mode: "custom" }).content, "阶段乙");

  const invalidIcon = resolveEnumSymbol(def, "c", { mode: "icon" });
  assert.equal(invalidIcon.fallbackReason, "invalid-icon");
  assert.equal(invalidIcon.kind, "text");
  assert.equal(invalidIcon.content, "阶段丙");
  assert.equal(resolveEnumSymbol(def, "c", { mode: "emoji" }).content, "🔧");
  assert.equal(resolveEnumSymbol(def, "d", { mode: "icon" }).fallbackReason, "invalid-icon");
  assert.equal(resolveEnumSymbol(def, "d", { mode: "custom" }).content, "<b>丁</b>");

  // 语法合法的 icon 若探针认为不可用（或探针抛错）也回退，不渲染空图标。
  const unavailable = resolveEnumSymbol(def, "e", { mode: "icon", iconExists: () => false });
  assert.equal(unavailable.fallback, true);
  assert.equal(unavailable.fallbackReason, "icon-unavailable");
  assert.equal(unavailable.content, "阶段戊");
  const throws = resolveEnumSymbol(def, "e", {
    mode: "icon",
    iconExists: () => {
      throw new Error("probe failed");
    },
  });
  assert.equal(throws.fallbackReason, "icon-unavailable");
  assert.equal(resolveEnumSymbol(def, "e", { mode: "icon", iconExists: () => true }).iconId, "check");

  // icon 可用性探针兼容 `lucide-` 前缀；短名与全名都可识别。
  const prefixed = createIconAvailabilityChecker(["lucide-check", "lucide-circle", "custom_icon"]);
  assert.equal(prefixed("check"), true);
  assert.equal(prefixed("lucide-check"), true);
  assert.equal(prefixed("custom_icon"), true);
  assert.equal(prefixed("missing"), false);
  assert.equal(isValidEnumIconName("check"), true);
  assert.equal(isValidEnumIconName("arrow-up"), true);
  assert.equal(isValidEnumIconName("Bad_Icon"), false);
  assert.equal(isValidEnumIconName("<svg>"), false);
  assert.equal(isValidEnumIconName(""), false);
  assert.equal(isValidEnumIconName("a".repeat(65)), false);

  // 非法运行期模式按 text 回退，不给空白。
  const badMode = resolveEnumSymbol(def, "a", { mode: "html" as EnumSymbolMode });
  assert.equal(badMode.fallbackReason, "invalid-mode");
  assert.equal(badMode.mode, "text");
  assert.equal(badMode.content, "阶段甲");
});

test("纯文本符号不注入 HTML，可访问名称与属性均转义", () => {
  const xss = `<img src=x onerror="alert('x')">`;
  const def: EnumDefinition = {
    id: "stage",
    field: "stage",
    label: `阶段"<x>&'`,
    displayMode: "custom",
    values: [
      { value: "x", label: `甲&'<b>"`, symbols: { custom: xss, text: xss, emoji: "🙂", icon: "check" } },
    ],
  };
  const custom = resolveEnumSymbol(def, "x");
  assert.equal(custom.fallback, false);
  const html = renderEnumSymbolHtml(custom);
  assert.ok(!html.includes("<img"), "自定义符号必须转义，不能成为 HTML 标签");
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;"));
  assert.ok(html.includes("阶段&quot;&lt;x&gt;&amp;&#39;：甲&amp;&#39;&lt;b&gt;&quot;"));
  assert.ok(html.includes('role="img"'));
  assert.ok(html.includes("sunlight-enum-symbol-custom"));

  // 未知值/回退标签同样转义。
  const unknown = resolveEnumSymbol(def, `<script>alert("x")</script>`);
  assert.equal(unknown.fallback, true);
  const unknownHtml = renderEnumSymbolHtml(unknown);
  assert.ok(!unknownHtml.includes("<script"));
  assert.ok(unknownHtml.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
  assert.ok(unknownHtml.includes("is-fallback"));
  assert.equal(escapeEnumHtml("&<>\"'"), "&amp;&lt;&gt;&quot;&#39;");

  // icon 模式只输出通过校验的 iconId；装饰图标 aria-hidden，外层 role=img + aria-label。
  const icon = resolveEnumSymbol(def, "x", { mode: "icon", iconExists: () => true });
  const iconHtml = renderEnumSymbolHtml(icon);
  assert.ok(iconHtml.includes('data-icon="check"'));
  assert.ok(iconHtml.includes('aria-hidden="true"'));
  assert.ok(iconHtml.includes("sunlight-enum-symbol-icon"));
  assert.ok(!iconHtml.includes("></span>alert"));
});

test("默认优先级种子与状态种子可独立覆盖显示模式而不改原目录", () => {
  const status = DEFAULT_STATUS_ENUM;
  const priority = DEFAULT_PRIORITY_ENUM;
  assert.equal(status.displayMode, "text");
  assert.equal(priority.displayMode, "text");
  const catalog = EnumCatalog.default().setDisplayMode("status", "emoji");
  assert.equal(catalog.get("status")?.displayMode, "emoji");
  assert.equal(status.displayMode, "text");
  assert.equal(resolveEnumSymbol(catalog.get("status")!, "doing").content, "🔄");
  assert.equal(catalog.get("priority")?.displayMode, "text");
  assert.equal(resolveEnumSymbol(catalog.get("priority")!, "P1").content, "P1 高");
});
