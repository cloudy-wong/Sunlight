// Sunlight lint entry (established during sunlight-maker T00).
// Runs TypeScript typecheck; no external linter is installed in this repo.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = resolve(root, "node_modules/typescript/bin/tsc");
const run = spawnSync(process.execPath, [tsc, "--noEmit", "-p", "tsconfig.json"], {
  cwd: root,
  stdio: "inherit",
});
process.exit(run.status ?? 1);
