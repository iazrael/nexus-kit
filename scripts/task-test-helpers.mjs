import { createHash as cryptoHash } from "node:crypto";
import { afterEach, after } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  rmSync,
  existsSync,
  realpathSync,
  readdirSync,
  unlinkSync,
  cpSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, spawn } from "node:child_process";

export const cli = fileURLToPath(new URL("../packages/devflow/dist/cli.js", import.meta.url));

export const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

export function git(root, ...args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

let templateRepoDir = null;
after(() => {
  if (templateRepoDir) {
    rmSync(templateRepoDir, { recursive: true, force: true });
    templateRepoDir = null;
  }
});
function ensureTemplateRepo() {
  if (templateRepoDir) return templateRepoDir;
  const root = mkdtempSync(join(tmpdir(), "sw-task-tpl-"));
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "task-test@example.invalid");
  git(root, "config", "user.name", "Task Test");
  writeFileSync(join(root, ".gitignore"), ".worktrees\nresearch/local\n");
  mkdirSync(join(root, "tasks"));
  writeFileSync(join(root, "tasks/协作规则.md"), "# 测试协作规则\n");
  writeFileSync(
    join(root, "nexus.config.json"),
    JSON.stringify({
      task: {
        version: 1,
        worktreeDir: ".worktrees",
        postCreate: [],
        tasksDir: "tasks",
        controlDir: "research/local/task-control",
        rules: ["tasks/协作规则.md"],
        executor: "agy",
        executors: {
          agy: {
            command: ["agy"],
            model: "test-model",
            effort: "medium",
            mode: "accept-edits",
            permissionArgs: [],
          },
        },
        budgetMinutes: 40,
        progressMinutes: 10,
        hardTimeoutMinutes: 0,
        executorEnvDeny: ["ALLOW_EVIDENCE_DELETE"],
      },
      worktree: { share: [], postCreate: [], postMerge: [] },
    }),
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  templateRepoDir = root;
  return root;
}
export function repo() {
  const root = mkdtempSync(join(tmpdir(), "sw-task-test-"));
  roots.push(root);
  cpSync(ensureTemplateRepo(), root, { recursive: true });
  return realpathSync(root);
}

function testEnv(extra = {}) {
  return {
    ...process.env,
    NEXUS_TASK_TERM_GRACE_MS: process.env.NEXUS_TASK_TERM_GRACE_MS ?? "600",
    ...extra,
  };
}

export function run(root, ...args) {
  return spawnSync(process.execPath, [cli, "task", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: testEnv(),
  });
}

export function success(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

export function taskPath(root, id = "cancel-buy") {
  return join(root, "tasks", `${id}.md`);
}

export function editTask(root, edit, id = "cancel-buy") {
  const file = taskPath(root, id),
    content = readFileSync(file, "utf8");
  const match = content.match(/<!-- task-config -->\n```json\n([\s\S]*?)\n```\n<!-- \/task-config -->/);
  const spec = JSON.parse(match[1]);
  edit(spec);
  writeFileSync(file, content.replace(match[1], JSON.stringify(spec, null, 2)));
}

export function configure(root, edit) {
  const file = join(root, "nexus.config.json"),
    cfg = JSON.parse(readFileSync(file, "utf8"));
  edit(cfg.task);
  writeFileSync(file, JSON.stringify(cfg));
}

export function ready(root, id = "cancel-buy") {
  success(run(root, "new", id, "--title", "取消购买核验"));
  editTask(
    root,
    (spec) => {
      spec.goal = "取消不扣款";
      spec.scope = "仅取消路径";
      spec.writable = ["artifact.txt"];
      spec.verify = [
        {
          name: "取消余额",
          argv: [
            process.execPath,
            "-e",
            "const fs=require('fs');if(fs.readFileSync('artifact.txt','utf8')!=='cancel-ok')process.exit(3);fs.writeFileSync(process.env.TASK_VERIFY_OUTPUT+'/result.txt','verified')",
          ],
        },
      ];
    },
    id,
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "task ready");
  return git(root, "rev-parse", "HEAD");
}

export const executor = fileURLToPath(new URL("./fixtures/task-executor.mjs", import.meta.url));

export function executorConfig(root) {
  configure(root, (cfg) => {
    cfg.executors.agy.command = [process.execPath, executor];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "executor config");
}

export function opencodeConfig(root, executorName = "opencode") {
  configure(root, (cfg) => {
    cfg.executors[executorName] = {
      command: [process.execPath, executor, "--opencode"],
      model: "opencode/test-model",
      permissionArgs: [],
    };
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "opencode executor config");
}

export function observedTask(root, id) {
  const response = run(root, "status", id);
  const unreadable = response.status === 1 && response.stdout.trimStart().startsWith("{") ? JSON.parse(response.stdout).tasks?.[0] : null;
  // git worktree add 会先建目录再检出文件；只等待这一种可恢复的状态。
  if (
    unreadable?.id === id &&
    unreadable.status === "未知" &&
    typeof unreadable.error === "string" &&
    unreadable.error.startsWith("ENOENT:") &&
    unreadable.error.includes(`/${id}.md'`)
  )
    return { task: null, error: unreadable.error };
  return { task: success(response).tasks[0], error: null };
}

export async function finished(root, id = "cancel-buy", attempts = 180) {
  let lastError = null;
  for (let n = 0; n < attempts; n++) {
    const { task, error } = observedTask(root, id);
    lastError = error;
    if (task?.run && !["starting", "running"].includes(task.run.state)) return task;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.fail(`执行器没有结束${lastError ? `：${lastError}` : ""}`);
}

export function detachedScenario(root, scenario, ...args) {
  return spawnSync(process.execPath, [cli, "task", ...args, "--detach"], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: testEnv({ TASK_TEST_SCENARIO: scenario }),
  });
}

export function delivered(root) {
  ready(root);
  success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  const wt = join(root, ".worktrees/cancel-buy");
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  writeFileSync(taskPath(wt), readFileSync(taskPath(wt), "utf8").replace(/^> 状态：.*$/m, "> 状态：待验收"));
  git(wt, "add", ".");
  git(wt, "commit", "-m", "delivery");
  return wt;
}

export function review(root, commit) {
  const path = join(root, "review.json");
  writeFileSync(
    path,
    JSON.stringify({
      commit,
      code: {
        passed: true,
        reviewer: "independent-reviewer",
        record: "独立审查通过；范围内无阻断问题",
      },
    }),
  );
  return path;
}

export function deliveredWithDeletion(root, editSpec, change = (wt) => unlinkSync(join(wt, "guide.jpg"))) {
  writeFileSync(join(root, "guide.jpg"), "image");
  git(root, "add", ".");
  git(root, "commit", "-m", "shared input");
  ready(root);
  editTask(root, editSpec);
  git(root, "add", ".");
  git(root, "commit", "-m", "deletion scope");
  success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  const wt = join(root, ".worktrees/cancel-buy");
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  change(wt);
  writeFileSync(taskPath(wt), readFileSync(taskPath(wt), "utf8").replace(/^> 状态：.*$/m, "> 状态：待验收"));
  git(wt, "add", "-A");
  git(wt, "commit", "-m", "delivery deletes shared input");
  return wt;
}

export function asyncRun(root, scenario, ...args) {
  const child = spawn(process.execPath, [cli, "task", ...args], {
    cwd: root,
    env: testEnv({ TASK_TEST_SCENARIO: scenario }),
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const result = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
  return { child, result };
}

export async function until(root, predicate, id = "cancel-buy", attempts = 100) {
  let lastError = null;
  for (let i = 0; i < attempts; i++) {
    const { task, error } = observedTask(root, id);
    lastError = error;
    if (task && predicate(task)) return task;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail(`任务未到达预期阶段${lastError ? `：${lastError}` : ""}`);
}

export function reworkMessage(root) {
  const p = join(root, "research/local/rework.json");
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(
    p,
    JSON.stringify({
      defects: "取消后余额变化",
      reproduce: "node cancel-probe.mjs --cancel",
      criteria: "余额与库存保持不变",
    }),
  );
  return p;
}

export function mainAuditFiles(root) {
  const dir = join(root, "research/local/task-control/cancel-buy/main-audit");
  return {
    dir,
    files: existsSync(dir) ? readdirSync(dir).filter((p) => p.endsWith(".json")) : [],
  };
}

export function mainReview(root) {
  const { dir, files } = mainAuditFiles(root);
  const incidents = files
    .filter((file) => !JSON.parse(readFileSync(join(dir, file))).passed)
    .map((id) => ({
      id,
      sha256: cryptoHash("sha256")
        .update(readFileSync(join(dir, id)))
        .digest("hex"),
    }));
  const file = join(root, "main-review.json");
  writeFileSync(
    file,
    JSON.stringify({
      reviewer: "coordinator",
      reason: "核对主仓改动，确认内容保留",
      incidents,
    }),
  );
  return file;
}

export function fingerprintDiagnostic(result, label) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, label);
  assert.match(result.stderr, /期望 SHA-256 [a-f0-9]{64}；实际 SHA-256 [a-f0-9]{64}/);
}

export function assertBaseWarning(result, base, mainHead) {
  assert.equal(result.status, 0, result.stderr);
  const info = JSON.parse(result.stdout);
  assert.ok(result.stderr.includes(base), result.stderr);
  assert.ok(result.stderr.includes(mainHead), result.stderr);
  assert.match(result.stderr, /固定起点.*不是主仓 HEAD.*祖先/);
  assert.match(result.stderr, /原任务工作树.*变基.*refresh-definition/);
  assert.match(result.stderr, /待验收.*task rework cancel-buy --message-file.*基准/);
  assert.match(info.baseWarning, /固定起点/);
  return info;
}

export function defaultOpencode(root) {
  opencodeConfig(root);
  configure(root, (cfg) => {
    cfg.executor = "opencode";
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "default opencode");
}

export function started(root) {
  ready(root);
  success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  return join(root, ".worktrees/cancel-buy");
}

export function addAcceptanceRows(wt, rows) {
  const file = taskPath(wt),
    content = readFileSync(file, "utf8");
  const separator = "| --- | --- | --- | --- | --- | --- |\n";
  assert.ok(content.includes(separator), "模板验收清单应有自验结果列");
  writeFileSync(file, content.replace(separator, separator + rows.map((cells) => `| ${cells.join(" | ")} |\n`).join("")));
}

export const goodRows = [
  ["A1", "运行取消探针", "余额不变", "out/result.txt", "重复取消", "通过：verify 输出 result.txt"],
  ["A2", "核对并发取消", "不重复退款", "-", "-", "不适用：本任务无并发入口"],
];

export function summaryFile(root, body = "改了什么：取消路径不再扣款\n验证如何：task verify 自验通过\n还有什么：无") {
  const dir = mkdtempSync(join(tmpdir(), "sw-task-summary-"));
  roots.push(dir);
  const file = join(dir, "summary.md");
  writeFileSync(file, body);
  return file;
}

export function commitAll(wt, message = "delivery work") {
  git(wt, "add", ".");
  git(wt, "commit", "-m", message);
}
