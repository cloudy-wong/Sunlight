/**
 * P-41 / F4 · 已有日记的「只追加 1 段」实现（A1 的 `append` 分支）。
 *
 * 口径（卡面动作 3 / A1 / 边界表第 3 行）：
 *  - 只在文件**没有** `%% sunlight:journal-fill … %%` 标记、且 frontmatter 里**没有** `type` 时追加：
 *    已有 `type: journal` 的日记（P-40 A1）保持 0 写；本分支只服务「v1 遗留日记」；
 *  - 追加内容 = 模板正文段（标记行 + 模板 body）；**原正文逐字保留**，只在末尾补段；
 *  - 末行判空行：正文末行非空时补 1 个空行分隔，避免内容黏连（末行已空则不再补）；
 *  - `type: journal` 插在 frontmatter 第一键（`C-08` §4.1 的 `type` 置顶口径），
 *    只插入一行、不改其余键、不重排正文；
 *  - 整篇计算完成后由调用方**一次原子写**落盘（`vault.process` 等价物），因此不存在「半写」。
 *
 * 纯函数、零 I/O、零 `obsidian` import：磁盘证据脚本、单测与产品路径共用同一份实现。
 */

import { countMarkers } from "./marker";

/** 追加段的输入（模板路径不参与本函数：幂等键在外层算好）。 */
export interface JournalAppendInput {
  /** 标记行（`markerLine(fillId)`，不带换行）。 */
  marker: string;
  /** 模板正文（已替换占位；`splitJournalNote(template).body`）。 */
  templateBody: string;
  /** 写入 frontmatter 的类型值；缺省 `journal`。 */
  typeValue?: string;
}

export type AppendReason = "append" | "marker" | "typed" | "template-empty";

/** 追加计划：`action` 决定是否真的写，`segment` 是逐字追加的文本。 */
export interface JournalAppendPlan {
  action: "append" | "skip";
  reason: AppendReason;
  /** 追加文本（含必要的空行分隔与结尾换行）；skip 时为空串。 */
  segment: string;
  /** 追加行数（= A1 的「模板段行数」，含分隔空行；`skip` 时 0）。 */
  segmentLines: number;
  /** 追加前的正文行数（A1 的「12 行」）。 */
  prefixBodyLines: number;
  /** 是否要补写 `type: journal`。 */
  addType: boolean;
  /** 追加后标记数（恒 1 或维持原值）。 */
  markerCountAfter: number;
}

interface RawNote {
  /** 原 frontmatter 块（含首尾 `---` 与块后换行）；无 frontmatter 时为空串。 */
  rawHead: string;
  /** `---` 之间的原文（不含两行 `---`）。 */
  frontmatterText: string;
  /** 正文（frontmatter 之后逐字）。 */
  body: string;
  hasFrontmatter: boolean;
  eol: "\n" | "\r\n";
}

const RAW_HEAD_RE = /^---(\r?\n)([\s\S]*?)\r?\n---(?:\r?\n)?/;

/** 把笔记拆成「frontmatter 原文块 + 正文」，正文逐字保留（不做 YAML 解析/重排）。 */
export function splitRawNote(text: string): RawNote {
  const match = RAW_HEAD_RE.exec(text);
  if (match === null) {
    return { rawHead: "", frontmatterText: "", body: text, hasFrontmatter: false, eol: "\n" };
  }
  const eol = (match[1] ?? "\n") === "\r\n" ? "\r\n" : "\n";
  return {
    rawHead: match[0],
    frontmatterText: match[2] ?? "",
    body: text.slice(match[0].length),
    hasFrontmatter: true,
    eol,
  };
}

/** frontmatter 原文里的键名集合（只做 `key:` 切分，不解析值）。 */
export function frontmatterKeys(frontmatterText: string): string[] {
  const keys: string[] = [];
  for (const line of frontmatterText.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0 || line.trimStart().startsWith("#")) {
      continue;
    }
    keys.push(line.slice(0, separator).trim());
  }
  return keys;
}

/** 行数（按 `\n` 计；末尾换行不算多一行）。 */
export function countLines(text: string): number {
  if (text === "") {
    return 0;
  }
  const normalized = text.replace(/\r\n/g, "\n");
  return normalized.endsWith("\n") ? normalized.split("\n").length - 1 : normalized.split("\n").length;
}

/** 正文是否已经以空行结尾（末行为空）。 */
export function endsWithBlankLine(body: string): boolean {
  if (body === "") {
    return true;
  }
  return /(\r?\n)[ \t]*\r?\n$/.test(body);
}

function templateBodyLines(templateBody: string): number {
  const normalized = templateBody.replace(/\r\n/g, "\n");
  if (normalized === "") {
    return 0;
  }
  return normalized.endsWith("\n") ? normalized.split("\n").length - 1 : normalized.split("\n").length;
}

/**
 * `planJournalAppend(text)`（卡面动作 3「先查标记与末行」）：
 * 只读判定是否追加、追加什么；不修改传入文本。
 */
export function planJournalAppend(text: string, input: JournalAppendInput): JournalAppendPlan {
  const note = splitRawNote(text);
  const keys = frontmatterKeys(note.frontmatterText);
  const hasType = keys.includes("type");
  const prefixBodyLines = countLines(note.body);
  const addType = !hasType;

  if (countMarkers(text) > 0) {
    return {
      action: "skip",
      reason: "marker",
      segment: "",
      segmentLines: 0,
      prefixBodyLines,
      addType: false,
      markerCountAfter: countMarkers(text),
    };
  }
  if (hasType) {
    // P-40 A1 回归护栏：已有 type（journal 等）的日记保持 0 写，只补「v1 遗留日记」。
    return {
      action: "skip",
      reason: "typed",
      segment: "",
      segmentLines: 0,
      prefixBodyLines,
      addType: false,
      markerCountAfter: 0,
    };
  }
  const bodyLines = templateBodyLines(input.templateBody);
  if (bodyLines === 0) {
    return {
      action: "skip",
      reason: "template-empty",
      segment: "",
      segmentLines: 0,
      prefixBodyLines,
      addType,
      markerCountAfter: 0,
    };
  }

  const eol = note.eol;
  const separator = endsWithBlankLine(note.body) ? "" : eol;
  const templateNormalized = input.templateBody.replace(/\r\n/g, "\n").replace(/\n+$/, "\n");
  const segment = `${separator}${input.marker}${eol}${templateNormalized.replace(/\n/g, eol)}`;
  return {
    action: "append",
    reason: "append",
    segment,
    segmentLines: (separator === "" ? 0 : 1) + 1 + bodyLines,
    prefixBodyLines,
    addType,
    markerCountAfter: 1,
  };
}

/** 把 `type: journal` 插到 frontmatter 第一键（无 frontmatter 时建一个三行块）。 */
export function insertJournalType(text: string, typeValue = "journal"): string {
  const note = splitRawNote(text);
  if (!note.hasFrontmatter) {
    return `---${note.eol}type: ${typeValue}${note.eol}---${note.eol}${text}`;
  }
  const head = `${"---"}${note.eol}type: ${typeValue}${note.eol}${note.frontmatterText}${note.eol}---${note.eol}`;
  return `${head}${note.body}`;
}

/**
 * `applyJournalAppend(text, plan)`：按计划返回新文本。
 *
 * 不命中的其余字节（含 frontmatter 未知键、正文缩进/代码块）逐字保留；追加段在最后。
 */
export function applyJournalAppend(text: string, plan: JournalAppendPlan): string {
  if (plan.action !== "append") {
    return text;
  }
  const withType = plan.addType ? insertJournalType(text) : text;
  return `${withType}${plan.segment}`;
}

/** `appendJournalSegment(text)`：一次算完「判定 + 应用」，返回可断言的结果。 */
export function appendJournalSegment(
  text: string,
  input: JournalAppendInput,
): { text: string; changed: boolean; plan: JournalAppendPlan } {
  const plan = planJournalAppend(text, input);
  const next = applyJournalAppend(text, plan);
  return { text: next, changed: plan.action === "append", plan };
}
