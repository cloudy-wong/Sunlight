// Sunlight test runner (established during sunlight-maker T00).
// Bundles tests/unit/**/*.test.ts with esbuild (NODE env, obsidian aliased to tests/stubs/obsidian.ts)
// and runs each bundle with node:test.
import { build } from "esbuild";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testRoot = resolve(root, "tests/unit");
const outRoot = resolve(root, ".test-dist");

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

const args = process.argv.slice(2);
let entries = [];
try {
  entries = walk(testRoot);
} catch {
  entries = [];
}
if (args.length > 0) {
  const wanted = new Set(args);
  entries = entries.filter((e) => {
    const rel = e.slice(root.length + 1).replaceAll("\\", "/");
    return [...wanted].some((w) => rel.includes(w));
  });
}
if (entries.length === 0) {
  console.error("[test] no test files found under tests/unit");
  process.exit(1);
}

rmSync(outRoot, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });

const bundles = [];
for (const entry of entries) {
  const rel = entry.slice(testRoot.length + 1).replace(/[\\/]/g, "__").replace(/\.test\.ts$/, ".test.cjs");
  const outfile = join(outRoot, rel);
  await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    sourcemap: "inline",
    logLevel: "warning",
    alias: { obsidian: resolve(root, "tests/stubs/obsidian.ts") },
  });
  bundles.push(outfile);
}

const run = spawnSync(process.execPath, ["--test", ...bundles], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, NODE_ENV: "test" },
});
process.exit(run.status ?? 1);
