import assert from "node:assert/strict";
import test from "node:test";
import { headingsOf, outlineFor } from "../../src/features/research/outline-command";
import { flattenOutline, outlineFromCache } from "../../src/features/research/outline-panel";

function appWithCache(cache: unknown, path = "note.md"): any {
  return {
    vault: {
      getAbstractFileByPath: (p: string) => (p === path ? { path: p } : null),
    },
    metadataCache: {
      getFileCache: () => cache,
    },
  };
}

const obsidianHeadings = {
  headings: [
    { heading: "总览", level: 1, position: { start: { line: 0 }, end: { line: 0 } } },
    { heading: "背景", level: 2, position: { start: { line: 4 }, end: { line: 4 } } },
    { heading: "", level: 2, position: { start: { line: 9 } } },
  ],
};

test("outlineFromCache 映射 Obsidian CachedMetadata.headings 的 heading/level/position", () => {
  const flat = flattenOutline(outlineFromCache(obsidianHeadings));
  assert.deepEqual(
    flat.map((node) => ({ level: node.level, text: node.text, line: node.line })),
    [
      { level: 1, text: "总览", line: 0 },
      { level: 2, text: "背景", line: 4 },
      { level: 2, text: "", line: 9 },
    ],
  );
  assert.equal(flat[0]?.children[0]?.text, "背景");
});

test("outlineFor 使用适配层后不再返回空标题（I-014）", () => {
  const app = appWithCache(obsidianHeadings);
  const nodes = outlineFor(app, "note.md");
  assert.deepEqual(
    nodes.map((node) => ({ level: node.level, text: node.text, line: node.line })),
    [
      { level: 1, text: "总览", line: 0 },
      { level: 2, text: "背景", line: 4 },
      { level: 2, text: "", line: 9 },
    ],
  );
  assert.ok(nodes.every((node) => typeof node.text === "string"));
});

test("headingsOf 返回与大纲一致的 HeadingLike 形状", () => {
  const app = appWithCache(obsidianHeadings);
  assert.deepEqual(headingsOf(app, "note.md"), [
    { level: 1, text: "总览", line: 0 },
    { level: 2, text: "背景", line: 4 },
    { level: 2, text: "", line: 9 },
  ]);
});

test("缺失文件、空缓存与非法标题数组安全降级", () => {
  assert.deepEqual(outlineFor(appWithCache(obsidianHeadings), "missing.md"), []);
  assert.deepEqual(outlineFor(appWithCache(null), "note.md"), []);
  assert.deepEqual(outlineFor(appWithCache({ headings: "bad" }), "note.md"), []);
  assert.deepEqual(headingsOf(appWithCache({}), "note.md"), []);
});
