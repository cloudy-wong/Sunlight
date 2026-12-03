/**
 * P-39 / C-01 §2 journal 模板占位 · `{{date}}` / `{{title}}` / `{{weather}}` 单遍替换。
 *
 * 口径（卡面动作 5、A4、算法段）：
 *  - 只替换三个已知占位，单遍 `replace(/{{(\w+)}}/g)`；**未识别占位原样保留**
 *    （`{{unknownVar}}` 不删、不改写，避免误吞模板作者自己的变量）；
 *  - `{{title}}` = 日记标题 = 文件名日期（与 `{{date}}` 同值，A4 期望两处都是 `2026-11-30`）；
 *  - 替换值里的换行压成空格，保证「模板行数不变」（A4 断言）；
 *  - 纯函数、零 I/O、零 `obsidian` import。
 */

import type { IsoDate } from "./date";

/** 已知占位的唯一清单（设置页提示与测试都读这一份）。 */
export const JOURNAL_PLACEHOLDERS = ["date", "title", "weather"] as const;
export type JournalPlaceholder = (typeof JOURNAL_PLACEHOLDERS)[number];

const PLACEHOLDER_RE = /{{(\w+)}}/g;

export interface JournalTemplateVars {
  /** `YYYY-MM-DD`；`{{date}}` 与 `{{title}}` 都用它。 */
  date: IsoDate;
  /** 可覆盖标题；默认与 `date` 相同。 */
  title?: string;
  /** 天气串；未配置来源时为 `""`（与 `C-01` 默认值一致）。 */
  weather?: string;
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

/**
 * 单遍替换模板里的三个已知占位；其余 `{{...}}` 原样返回。
 *
 * 因为用函数式 replacement，替换值里即使含 `$&` / `$1` 也不会被二次展开；
 * 又因为不做递归替换，`{{weather}}` 的值里即便出现 `{{date}}` 也不会被再次替换。
 */
export function fillJournalTemplate(template: string, vars: JournalTemplateVars): string {
  const values: Record<JournalPlaceholder, string> = {
    date: singleLine(vars.date),
    title: singleLine(vars.title ?? vars.date),
    weather: singleLine(vars.weather ?? ""),
  };
  return template.replace(PLACEHOLDER_RE, (whole: string, key: string) => {
    return (JOURNAL_PLACEHOLDERS as readonly string[]).includes(key)
      ? values[key as JournalPlaceholder]
      : whole;
  });
}

/** 模板/正文里的占位名（按出现顺序，含重复）；A4 用它证明未知占位仍在。 */
export function listPlaceholders(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const key = match[1];
    if (key !== undefined) {
      found.push(key);
    }
  }
  return found;
}

/** 行数（`\r\n` / `\r` / `\n` 都算一个换行）；用于 A4「模板行数不变」比对。 */
export function templateLineCount(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return text.split(/\r\n|\r|\n/).length;
}
