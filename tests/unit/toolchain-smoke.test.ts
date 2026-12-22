import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

test("manifest version matches package version", () => {
  const manifest = JSON.parse(readFileSync(resolve(process.cwd(), "manifest.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8"));
  assert.equal(manifest.version, pkg.version);
});

test("strict date helper is usable from unit tests", async () => {
  const { isValidStrictDate } = await import("../../src/features/tasks/schema");
  assert.equal(isValidStrictDate("2026-02-28"), true);
  assert.equal(isValidStrictDate("2026-02-30"), false);
});
