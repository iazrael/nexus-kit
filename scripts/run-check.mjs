/**
 * 并行完成标准检查（pnpm check）：
 * 1. 先串行执行一次 pnpm build；
 * 2. 并行执行所有快检（docs:check、dist:check、boot-es5、lint、format:check、typecheck、template 测试与构建），失败立即中止；
 * 3. 按可用 CPU 核数分配并发配额，并行执行 vitest 与全部 task 集成测试，避免过度超配导致调度抖动。
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

function runStep(name, cmd, args) {
  return new Promise((resolve) => {
    const start = performance.now();
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    child.on("error", (error) => {
      resolve({ name, ok: false, ms: performance.now() - start, output: `${output}\n${error.message}`.trim() });
    });
    child.on("close", (code, signal) => {
      resolve({
        name,
        ok: code === 0,
        ms: performance.now() - start,
        output: code === 0 ? output : `${output}\n[exit ${String(code ?? signal)}]`.trim(),
      });
    });
  });
}

function fmt(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

async function runStage(steps) {
  const results = await Promise.all(
    steps.map(async ([name, cmd, args]) => {
      const res = await runStep(name, cmd, args);
      console.log(`[check] ${res.ok ? "✓" : "✗"} ${res.name} (${fmt(res.ms)})`);
      return res;
    }),
  );
  return results;
}

const wallStart = performance.now();
const build = await runStep("build", "pnpm", ["build"]);
console.log(`[check] ${build.ok ? "✓" : "✗"} ${build.name} (${fmt(build.ms)})`);
if (!build.ok) {
  console.error(`\n=== ${build.name} failed ===\n${build.output}`);
  process.exit(1);
}

const fastSteps = [
  ["docs:check", "node", ["packages/devflow/src/cli.ts", "docs-audit"]],
  ["dist:check", "node", ["scripts/check-dist-fresh.ts"]],
  ["boot-es5", "node", ["scripts/check-boot-es5.ts"]],
  ["lint", "pnpm", ["lint"]],
  ["format:check", "pnpm", ["format:check"]],
  ["typecheck", "pnpm", ["typecheck"]],
  ["template:test", "pnpm", ["-F", "nexus-webapp-template", "test"]],
  ["template:build", "pnpm", ["-F", "nexus-webapp-template", "build"]],
];

const fastResults = await runStage(fastSteps);
const fastFailed = fastResults.filter((r) => !r.ok);
if (fastFailed.length > 0) {
  for (const r of fastFailed) {
    console.error(`\n=== ${r.name} failed (${fmt(r.ms)}) ===\n${r.output}`);
  }
  console.error(`\n[check] 快检阶段 ${fastFailed.length}/${fastResults.length} 项失败（总耗时 ${fmt(performance.now() - wallStart)}）`);
  process.exit(1);
}

const cores = Math.max(2, availableParallelism());
const vitestWorkers = Math.max(1, Math.min(4, Math.floor(cores * 0.35)));
const taskWorkers = Math.max(1, cores - vitestWorkers);
const taskTestFiles = readdirSync("scripts")
  .filter((name) => /^task-.*\.test\.mjs$/.test(name))
  .sort()
  .map((name) => join("scripts", name));

const heavyResults = await runStage([
  ["vitest", "pnpm", ["test", "--", `--maxWorkers=${String(vitestWorkers)}`]],
  ["task:test", process.execPath, ["--test", `--test-concurrency=${String(taskWorkers)}`, ...taskTestFiles]],
]);

const heavyFailed = heavyResults.filter((r) => !r.ok);
const totalMs = performance.now() - wallStart;
if (heavyFailed.length > 0) {
  for (const r of heavyFailed) {
    console.error(`\n=== ${r.name} failed (${fmt(r.ms)}) ===\n${r.output}`);
  }
  console.error(`\n[check] 测试阶段 ${heavyFailed.length}/${heavyResults.length} 项失败（总耗时 ${fmt(totalMs)}）`);
  process.exit(1);
}
console.log(`[check] 全部 ${1 + fastResults.length + heavyResults.length} 项通过（总耗时 ${fmt(totalMs)}）`);
