/**
 * P-55 · legacy `.canvas` 迁移：缺 `version` 补 `"1.0"`，**只加不改**。
 *
 * 规则（卡面动作序列 5 + 验收 A4）：
 * - 只在顶层缺少 `"version"` 键时插入一行 `"version": "1.0",`（紧跟第一个 `{`），其余字节一律不动；
 * - 缩进/换行沿用原文件第一行的格式（2 空格、4 空格、Tab、CRLF 都能原样保留）；
 * - 幂等：第二次调用 `migrated=0` 且文本不变（严格按键是否存在判断，不用 `??`）；
 * - 非法 JSON 返回 `E-CANVAS-SHAPE`，不写盘（调用方负责落盘）。
 */

export type CanvasMigration =
  | { ok: true; text: string; migrated: 0 | 1; inserted?: string }
  | { ok: false; text: string; migrated: 0; code: "E-CANVAS-SHAPE"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 对一份 `.canvas` 文本做 legacy 迁移（纯函数，不读写磁盘）。
 *
 * `inserted` 返回实际插入的字节串，证据脚本可直接用它做「去掉这一行后 sha256 不变」的复算。
 */
export function migrateCanvas(text: string): CanvasMigration {
  if (typeof text !== "string" || text.trim().length === 0) {
    return { ok: false, text, migrated: 0, code: "E-CANVAS-SHAPE", message: "canvas 文本为空" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    return {
      ok: false,
      text,
      migrated: 0,
      code: "E-CANVAS-SHAPE",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (!isRecord(parsed)) {
    return { ok: false, text, migrated: 0, code: "E-CANVAS-SHAPE", message: "canvas 顶层必须是 JSON 对象" };
  }

  // 严格按键存在性判断：缺键才迁移；`version: null` 也算「已存在」，避免写出重复键。
  if (Object.prototype.hasOwnProperty.call(parsed, "version")) {
    return { ok: true, text, migrated: 0 };
  }

  const brace = text.indexOf("{");
  if (brace === -1) {
    return { ok: false, text, migrated: 0, code: "E-CANVAS-SHAPE", message: "找不到 JSON 对象起始的 {" };
  }

  const lineEnding = text.includes("\r\n") ? "\r\n" : "\n";
  const afterBrace = text.slice(brace + 1);
  // 第一行（首键所在行）的缩进：保持原文件风格，只加一行、不动其余字节。
  const firstLine = /^(?:\r?\n)([ \t]+)(?=["])/.exec(afterBrace);
  const indent = firstLine?.[1] ?? "  ";
  const inserted = `${lineEnding}${indent}"version": "1.0",`;
  const migratedText = `${text.slice(0, brace + 1)}${inserted}${text.slice(brace + 1)}`;

  return { ok: true, text: migratedText, migrated: 1, inserted };
}
