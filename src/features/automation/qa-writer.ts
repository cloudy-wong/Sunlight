/**
 * QA/test-only file writer hook.
 *
 * The plugin itself must not import Node `fs` (community review flags direct
 * filesystem access). QA harnesses install a writer on `globalThis` before
 * driving the plugin; production runs with no writer and keeps the in-memory
 * buffers only.
 */
export type QaWriter = (path: string, data: string) => void;

declare global {
  var __SUNLIGHT_QA_WRITE__: QaWriter | undefined;
}

/** Install (or clear with `null`) the QA file writer. */
export function installQaWriter(writer: QaWriter | null): void {
  globalThis.__SUNLIGHT_QA_WRITE__ = writer ?? undefined;
}

/** Current writer, if a QA harness installed one. */
export function qaWriter(): QaWriter | null {
  const writer = globalThis.__SUNLIGHT_QA_WRITE__;
  return typeof writer === "function" ? writer : null;
}
