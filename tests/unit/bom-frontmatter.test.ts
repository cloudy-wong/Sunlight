import assert from "node:assert/strict";
import test from "node:test";
import { parseYaml, stringifyYaml } from "obsidian";
import {
  applyFrontmatterPatchToText,
  processFrontMatterSafely,
  writeFrontMatter,
  type FrontmatterYamlCodec,
  type MutationHost,
} from "../../src/core/mutation/process";
import { createSaveHook } from "../../src/features/automation/save-hook";

const BOM = "\uFEFF";
const ID = "m-00000001-00000001";

function countFences(text: string): number {
  const content = text.startsWith(BOM) ? text.slice(1) : text;
  return (content.match(/^---[ \t]*$/gm) ?? []).length;
}

function parseLeadingFrontmatter(text: string): Record<string, unknown> {
  const content = text.startsWith(BOM) ? text.slice(1) : text;
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line));
  if (end < 0) return {};
  return parseYaml(lines.slice(1, end).join("\n")) as Record<string, unknown>;
}

/**
 * 模拟 Obsidian 1.15.1 的磁盘行为：`fileManager.processFrontMatter` 遇到首字节 BOM 时把
 * 文件当成无 frontmatter，并前置一个新块（B-03/I-012 的真实故障）。
 */
class FakeHost {
  content: string;
  platformCalls = 0;
  processCalls = 0;
  writeCalls = 0;

  constructor(content: string) {
    this.content = content;
  }

  private write(next: string): void {
    this.content = next;
    this.writeCalls += 1;
  }

  vault = {
    // 真实 Obsidian 1.15.1：Vault.read 剥掉首字节 BOM，adapter.read 返回原始文本。
    adapter: {
      read: async (_path: string): Promise<string> => this.content,
    },
    cachedRead: async (_file: { path: string }): Promise<string> =>
      this.content.startsWith(BOM) ? this.content.slice(1) : this.content,
    read: async (_file: { path: string }): Promise<string> =>
      this.content.startsWith(BOM) ? this.content.slice(1) : this.content,
    process: async (_file: { path: string }, fn: (data: string) => string): Promise<string> => {
      this.processCalls += 1;
      const next = fn(this.content);
      this.write(next);
      return next;
    },
    getAbstractFileByPath: (path: string) => ({ path }),
  };

  fileManager = {
    processFrontMatter: async (
      _file: { path: string },
      fn: (frontmatter: Record<string, unknown>) => void,
    ): Promise<void> => {
      this.platformCalls += 1;
      if (this.content.startsWith(BOM)) {
        // Obsidian 1.15.1 的实际故障路径：BOM 让开头 `---` 不被识别，于是把新块前置。
        const fresh: Record<string, unknown> = {};
        fn(fresh);
        this.write(`---\n${stringifyYaml(fresh)}\n---\n${this.content}`);
        return;
      }
      const lines = this.content.split(/\r?\n/);
      if (lines[0]?.trim() !== "---") {
        const fresh: Record<string, unknown> = {};
        fn(fresh);
        this.write(`---\n${stringifyYaml(fresh)}\n---\n${this.content}`);
        return;
      }
      const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line));
      const fm = parseYaml(lines.slice(1, end).join("\n")) as Record<string, unknown>;
      fn(fm);
      const body = lines.slice(end + 1).join("\n");
      this.write(`---\n${stringifyYaml(fm)}\n---\n${body}`);
    },
  };

  metadataCache = {
    getFileCache: (_file: { path: string }) => ({ frontmatter: parseLeadingFrontmatter(this.content) }),
  };

  host(): MutationHost {
    return {
      vault: this.vault,
      fileManager: this.fileManager,
      metadataCache: this.metadataCache,
    };
  }
}

test("applyFrontmatterPatchToText：保留 BOM/未知字段/正文，只改目标键", () => {
  const raw = `${BOM}---\ntitle: Demo\nstatus: todo\nunknown_key: keep-me\ntags: [a, b]\n---\n\n# Body\n\nparagraph\n`;
  const out = applyFrontmatterPatchToText(raw, (fm) => {
    fm.status = "doing";
    fm.related = ["[[qa-canvas]]"];
    delete fm.title;
  });

  assert.equal(out.startsWith(BOM), true);
  assert.equal(out.startsWith(`${BOM}${BOM}`), false);
  assert.equal(countFences(out), 2);
  assert.equal(out.includes(`${BOM}${BOM}`), false);
  assert.equal(out.includes("# Body\n\nparagraph"), true);
  assert.equal(out.includes(BOM), true, "BOM 必须保留");

  const fm = parseLeadingFrontmatter(out);
  assert.equal(fm.status, "doing");
  assert.deepEqual(fm.related, ["[[qa-canvas]]"]);
  assert.equal(fm.unknown_key, "keep-me");
  assert.deepEqual(fm.tags, ["a", "b"]);
  assert.equal("title" in fm, false);
});

test("applyFrontmatterPatchToText：BOM 且无 frontmatter 时插到 BOM 之后", () => {
  const raw = `${BOM}# Just body\n\nhello\n`;
  const out = applyFrontmatterPatchToText(raw, (fm) => {
    fm.type = "note";
    fm.related = ["[[qa-canvas]]"];
  });

  assert.equal(out.startsWith(`${BOM}---`), true);
  assert.equal(countFences(out), 2);
  assert.equal(out.endsWith("\n# Just body\n\nhello\n"), true);
  const fm = parseLeadingFrontmatter(out);
  assert.equal(fm.type, "note");
  assert.deepEqual(fm.related, ["[[qa-canvas]]"]);
});

test("applyFrontmatterPatchToText：CRLF 换行风格保留", () => {
  const raw = `${BOM}---\r\ntitle: CRLF\r\n---\r\n\r\nbody\r\n`;
  const out = applyFrontmatterPatchToText(raw, (fm) => {
    fm.status = "done";
  });
  assert.equal(out.startsWith(`${BOM}---\r\n`), true);
  assert.equal(out.includes("---\r\n\r\nbody\r\n"), true);
  assert.equal(/(?<!\r)\n/.test(out), false);
  assert.equal(parseLeadingFrontmatter(out).status, "done");
});

test("applyFrontmatterPatchToText：交给 YAML 解析器的 frontmatter 不含闭合围栏", () => {
  const raw = `${BOM}---\ntitle: Demo\nstatus: todo\n---\n\nBody\n`;
  let parsedText = "";
  applyFrontmatterPatchToText(
    raw,
    (fm) => {
      fm.status = "doing";
    },
    {
      parse: (text) => {
        parsedText = text;
        // 近似真实 YAML：frontmatter 里出现裸 `---` 文档分隔符会抛错。
        if (/^(?:---|\.\.\.)[ \t]*$/m.test(text)) {
          throw new Error("Source contains multiple documents");
        }
        return { title: "Demo", status: "todo" };
      },
      stringify: () => "title: Demo\nstatus: doing",
    },
  );
  assert.equal(parsedText, "title: Demo\nstatus: todo\n");
});

test("writeFrontMatter：BOM 文件走单次 vault.process，不触发平台 processFrontMatter", async () => {
  const raw = `${BOM}---\ntitle: Demo\nstatus: todo\nobsolete: remove-me\nunknown_key: keep-me\n---\n\n# Body\n\nparagraph\n`;
  const fake = new FakeHost(raw);
  const result = await writeFrontMatter(
    fake.host(),
    "note.md",
    { status: "doing", priority: "high", obsolete: undefined },
    ID,
  );

  assert.equal(result.ok, true);
  assert.equal(result.written, 1);
  assert.equal(result.reason, undefined);
  assert.equal(fake.platformCalls, 0, "BOM 路径不得触发已知有缺陷的平台写");
  assert.equal(fake.processCalls, 1, "整篇只能有一次原子写");
  assert.equal(fake.writeCalls, 1);
  assert.equal(fake.content.startsWith(`${BOM}---`), true);
  assert.equal(fake.content.startsWith(`${BOM}${BOM}`), false);
  assert.equal(countFences(fake.content), 2);
  assert.equal(fake.content.includes("# Body\n\nparagraph"), true);

  const fm = parseLeadingFrontmatter(fake.content);
  assert.equal(fm.status, "doing");
  assert.equal(fm.priority, "high");
  assert.equal(fm.unknown_key, "keep-me");
  assert.equal("obsolete" in fm, false);
  assert.equal(result.after?.status, "doing");
  assert.equal(result.after?.priority, "high");
  assert.equal("obsolete" in (result.after ?? {}), false);
  assert.equal(result.before?.obsolete, "remove-me");
});

test("writeFrontMatter：非 BOM 文件保持平台 processFrontMatter 路径（仍只写 1 次）", async () => {
  const fake = new FakeHost("---\ntitle: Demo\nstatus: todo\n---\n\n# Body\n");
  const result = await writeFrontMatter(fake.host(), "note.md", { status: "doing", obsolete: undefined }, ID);

  assert.equal(result.ok, true);
  assert.equal(result.written, 1);
  assert.equal(fake.platformCalls, 1);
  assert.equal(fake.processCalls, 0);
  assert.equal(fake.writeCalls, 1);
  assert.equal(fake.content.startsWith("---\n"), true);
  assert.equal(countFences(fake.content), 2);
  assert.equal(parseLeadingFrontmatter(fake.content).status, "doing");
  assert.equal(parseLeadingFrontmatter(fake.content).title, "Demo");
});

test("processFrontMatterSafely：save-hook/journal 这类直接调用点对 BOM 文件同样安全", async () => {
  const raw = `${BOM}---\ntitle: Journal\nlast-updated: 2026-12-21T00:00:00.000Z\nunknown_key: keep-me\n---\n\nDaily body\n`;
  const fake = new FakeHost(raw);
  await processFrontMatterSafely(
    { vault: fake.vault, fileManager: fake.fileManager },
    { path: "journal.md" },
    (fm) => {
      fm["last-updated"] = "2026-12-22T00:00:00.000Z";
    },
  );

  assert.equal(fake.platformCalls, 0);
  assert.equal(fake.processCalls, 1);
  assert.equal(fake.writeCalls, 1);
  assert.equal(fake.content.startsWith(`${BOM}---`), true);
  assert.equal(countFences(fake.content), 2);
  assert.equal(fake.content.includes("Daily body"), true);
  const fm = parseLeadingFrontmatter(fake.content);
  assert.equal(fm["last-updated"], "2026-12-22T00:00:00.000Z");
  assert.equal(fm.unknown_key, "keep-me");
});

test("processFrontMatterSafely：非 BOM 文件仍走平台 processFrontMatter", async () => {
  const fake = new FakeHost("---\ntitle: Note\n---\n\nBody\n");
  await processFrontMatterSafely(
    { vault: fake.vault, fileManager: fake.fileManager },
    { path: "note.md" },
    (fm) => {
      fm.status = "done";
    },
  );
  assert.equal(fake.platformCalls, 1);
  assert.equal(fake.processCalls, 0);
  assert.equal(parseLeadingFrontmatter(fake.content).status, "done");
});

test("writeFrontMatter：BOM 文件 YAML 解析失败时不落半写、返回失败", async () => {
  const raw = `${BOM}---\ntitle: Demo\n---\n\nBody\n`;
  const fake = new FakeHost(raw);
  const codec: FrontmatterYamlCodec = {
    parse: () => {
      throw new Error("invalid yaml");
    },
    stringify: () => "",
  };
  const result = await writeFrontMatter(
    fake.host(),
    "note.md",
    { status: "doing" },
    ID,
    { yamlCodec: codec },
  );

  assert.equal(result.ok, false);
  assert.equal(result.written, 0);
  assert.equal(result.reason, "io");
  assert.equal(fake.content, raw, "失败时文件内容必须原样不动");
  assert.equal(fake.platformCalls, 0);
  assert.equal(fake.writeCalls, 0);
});

test("writeFrontMatter：options.yamlCodec 在 BOM 路径被实际使用", async () => {
  const fake = new FakeHost(`${BOM}---\nold: value\n---\n\nBody\n`);
  const codec: FrontmatterYamlCodec = {
    parse: () => ({ alpha: "one", dropped: true }),
    stringify: (value) => {
      const fm = value as Record<string, unknown>;
      return `alpha: ${String(fm.alpha)}\nbeta: ${String(fm.beta)}`;
    },
  };
  const result = await writeFrontMatter(
    fake.host(),
    "note.md",
    { beta: "two" },
    ID,
    { yamlCodec: codec },
  );

  assert.equal(result.ok, true);
  assert.equal(fake.platformCalls, 0);
  assert.equal(fake.processCalls, 1);
  assert.equal(fake.content, `${BOM}---\nalpha: one\nbeta: two\n---\n\nBody\n`);
});

test("save-hook：BOM 文件格式化与 last-updated 写回均保留 BOM 和单 frontmatter", async () => {
  const fake = new FakeHost(
    `${BOM}---\ntitle: Demo\nunknown_key: keep-me\n---\n\n# Title   \n\n-  item\n`,
  );
  const hook = createSaveHook({
    vault: fake.vault,
    fileManager: fake.fileManager,
    settings: () => ({ formatOnSave: true, updateLastModified: true }),
    clock: {
      now: () => 1_700_000_000_000,
      iso: (ms) => new Date(ms).toISOString(),
    },
    emit: () => undefined,
  });

  const result = await hook.handleModify({ path: "note.md" });
  assert.equal(result.echo, false);
  assert.equal(result.wrote, true);
  assert.equal(result.lastUpdatedWritten, true);
  assert.equal(fake.content.startsWith(`${BOM}---`), true);
  assert.equal(fake.content.includes(`${BOM}${BOM}`), false);
  assert.equal(countFences(fake.content), 2);
  assert.equal(fake.content.includes("# Title\n"), true);
  assert.equal(fake.content.includes("- item\n"), true);
  const fm = parseLeadingFrontmatter(fake.content);
  assert.equal(fm.title, "Demo");
  assert.equal(fm.unknown_key, "keep-me");
  assert.equal(fm["last-updated"], "2023-11-14T22:13:20.000Z");
});
